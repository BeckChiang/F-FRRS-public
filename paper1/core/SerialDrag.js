import {solidMeshes} from "../utils/FHB20.js";
import * as THREE from "three";
import {checkPortSweep,checkSweep} from "./BranchMotion.js";

const rotate=(p,m,t)=>p.sub(m.center).applyAxisAngle(m.axis,m.angle*t).add(m.center);
export function transformPoint(p,path,t=1){
  const x=p.clone();
  for(let j=path.length-1;j>=0;j--)rotate(x,path[j],t);
  return x;
}

// In the frame preceding joint j, downstream rotations act first.
// Coordinate descent minimises Cartesian target error on each joint circle.
export function fitSerial(ms,origin,cuts,target){
  const candidates=cuts.filter(c=>c.split.length===1)
    .sort((a,b)=>b.followers.length-a.followers.length);
  const plans=[];
  for(const root of candidates){
    const path=[root];
    for(const c of candidates){
      const last=path.at(-1);
      if(last.followers.includes(c.i)&&c.followers.every(i=>last.followers.includes(i)))path.push(c);
    }
    if(path.length<2||plans.some(p=>p.moves.some(m=>m.idx===root.i)))continue;
    const moves=path.map(c=>{
      const m=ms[c.i];
      return {idx:c.i,branch:c.b?"L2":"L1",startAngle:c.b?m.l2Angle:m.l1Angle,
        center:c.center.clone(),axis:c.axis.clone(),angle:0,followers:c.followers,
        initial:c.followers.map(i=>({position:ms[i].position.clone(),quaternion:ms[i].group.quaternion.clone()}))};
    });

    for(let pass=0;pass<14;pass++){
      for(let j=moves.length-1;j>=0;j--){
        const m=moves[j],desired=target.clone();
        for(let i=0;i<j;i++)rotate(desired,moves[i],-1);
        const r=transformPoint(origin,moves.slice(j+1)).sub(m.center);
        r.addScaledVector(m.axis,-r.dot(m.axis));
        if(r.lengthSq()<1e-16)continue;
        const t=desired.sub(m.center);
        m.angle=Math.atan2(m.axis.clone().cross(r).dot(t),r.dot(t));
      }
      if(transformPoint(origin,moves).distanceToSquared(target)<1e-20)break;
    }
    const active=moves.filter(m=>Math.abs(m.angle)>1e-12);
    if(active.length<2)continue;
    for(const scale of [1,.5,.25]){
      const trial=active.map(m=>({...m,angle:m.angle*scale,delta:THREE.MathUtils.radToDeg(m.angle*scale),serial:true}));
      plans.push({moves:trial,error:transformPoint(origin,trial).distanceToSquared(target)});
    }
  }
  return plans;
}

const basis=[new THREE.Vector3(1,0,0),new THREE.Vector3(0,1,0),new THREE.Vector3(0,0,1)];
function vertices(mesh){
  const a=mesh.geometry.attributes.position,points=new Map();
  for(let j=0;j<a.count;j++){
    const p=new THREE.Vector3().fromBufferAttribute(a,j).applyMatrix4(mesh.matrixWorld);
    points.set(p.toArray().join(),p);
  }
  return [...points.values()];
}

// After removing the common prefix, each point is a sum of rotated
// constant link vectors. Bound its second derivative by the sum of
// length * (sum of absolute upstream angular speeds)^2. Linear chord
// interpolation then has error <= M * dt^2 / 8, also after projection.
function curvature(points,path){
  let speed=0,total=0;
  for(const [i,m] of path.entries()){
    speed+=Math.abs(m.angle);
    const length=path[i+1]?m.center.distanceTo(path[i+1].center):Math.max(...points.map(p=>p.distanceTo(m.center)));
    total+=length*speed*speed;
  }
  return total;
}
function span(points,n){
  let low=Infinity,high=-Infinity;
  for(const p of points){const v=p.dot(n);low=Math.min(low,v);high=Math.max(high,v)}
  return [low,high];
}
export function checkSerial(s,moves,ground){
  const depth=(i,p)=>{
    let n=0;
    for(const m of moves){
      if(m.followers.includes(i)||m.idx===i&&p>0&&m.branch===(p<=2?"L1":"L2"))n++;
    }
    return n;
  };
  // Direct neighbours have an exact single-axis relative sweep.
  for(const [j,m] of moves.entries()){
    const error=checkPortSweep(s,m.branch,m.delta,m.idx)??checkSweep(s,(i,p)=>depth(i,p)===j+1,
      m.center,m.axis,m.angle,null,ground&&j===0,(i,p)=>![j,j+1].includes(depth(i,p)));
    if(error)return error;
  }
  const parts=[];
  for(const [i,m] of s.mechanisms.entries()){
    m.group.updateMatrixWorld(true);
    for(const [p,mesh] of solidMeshes(m.group)){
      parts.push({id:m.id,p,d:depth(i,p),points:vertices(mesh),axes:basis.map(n=>n.clone().transformDirection(mesh.matrixWorld))});
    }
  }
  let budget=6000;
  function verify(a,b){
    const path=moves.slice(b?.d??0,a.d);
    const M=curvature(a.points,path);
    const axes=b?[...basis,...b.axes,...a.axes]:[basis[2]];
    const fixed=b?axes.map(n=>span(b.points,n)):null;
    const at=t=>a.points.map(p=>transformPoint(p,path,t));
    function interval(left,right,lo,hi,level){
      if(--budget<0)return false;
      const pad=M*(hi-lo)**2/8;
      for(const [j,n] of axes.entries()){
        const x=span(left,n),y=span(right,n);
        const low=Math.min(x[0],y[0])-pad,high=Math.max(x[1],y[1])+pad;
        if(!b?low>=-1e-7:low>=fixed[j][1]-1e-7||high<=fixed[j][0]+1e-7)return true;
      }
      if(level>=13)return false;
      const mid=(lo+hi)/2,half=at(mid);
      return interval(left,half,lo,mid,level+1)&&interval(half,right,mid,hi,level+1);
    }
    return interval(a.points,at(1),0,1,0);
  }
  for(const a of parts)if(a.d>=2){
    const refusal=b=>({code:"SERIAL_CLEARANCE_UNCERTIFIED",
      zh:"联动净空无法确认 #"+a.id+" / "+(b?"#"+b.id:"基准面"),
      en:"Cannot certify serial clearance #"+a.id+" / "+(b?"#"+b.id:"ground"),
      details:{moduleId:a.id,port:a.p,otherId:b?.id,otherPort:b?.p,budgetExceeded:budget<0}});
    if(ground&&!verify(a,null))return refusal(null);
    if(s.rules?.collision!==false)for(const b of parts)if(b.d<a.d-1&&!verify(a,b))return refusal(b);
  }
}
