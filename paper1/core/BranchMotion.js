import {translationInterval} from "./GenerationClearance.js";
import {solidMeshes} from "../utils/FHB20.js";
import * as THREE from "three";

// Bound each vertex projection over the entire angular interval, including
// interior extrema. The axes of both the world and the rotating frame are
// tested. Inconclusive intervals are subdivided and ultimately refused.
const epsilon = 1e-7;
const axes = [new THREE.Vector3(1,0,0), new THREE.Vector3(0,1,0), new THREE.Vector3(0,0,1)];

// Geometry is shared across identical halves and poses. Cache only immutable
// local points. Exclude child overlays (port sites, selections) from all bounds.
const uniqueVertices=new WeakMap();
function vertices(mesh) {
  const pos=mesh.geometry.attributes.position;
  let vs=uniqueVertices.get(pos);
  if(!vs){
    const map=new Map();
    for(let i=0;i<pos.count;i++){
      const p=new THREE.Vector3().fromBufferAttribute(pos,i);
      map.set(p.toArray().join(","),p);
    }
    vs=[...map.values()];
    uniqueVertices.set(pos,vs);
  }
  return vs;
}
function meshBounds(mesh){
  const box=new THREE.Box3(),v=new THREE.Vector3();
  for(const p of vertices(mesh))box.expandByPoint(v.copy(p).applyMatrix4(mesh.matrixWorld));
  return box;
}
function coefficients(mesh, pivot, axis) {
  const rows=[[],[],[]],v=new THREE.Vector3(),along=v.clone(),cross=v.clone();
  for(const p of vertices(mesh)){
    v.copy(p).applyMatrix4(mesh.matrixWorld).sub(pivot);
    along.copy(axis).multiplyScalar(axis.dot(v));
    cross.crossVectors(axis,v);
    for(let k=0;k<3;k++){
      const c=along.getComponent(k);
      rows[k].push([c,v.getComponent(k)-c,cross.getComponent(k)]);
    }
  }
  return rows;
}

function range(rows, start, end) {
  let low = Infinity, high = -Infinity, atMin = start;
  for (const [c,a,b] of rows) {
    const project = t => c+a*Math.cos(t)+b*Math.sin(t);
    const first = project(start), last = project(end);
    if (first < low) { low = first; atMin = start; }
    if (last < low) { low = last; atMin = end; }
    high = Math.max(high,first,last);
    if(start===end)continue;
    const peak = Math.atan2(b,a);
    for (let k = Math.ceil((start-peak)/Math.PI); peak+k*Math.PI < end; k++) {
      const v = project(peak+k*Math.PI);
      if (v < low) { low = v; atMin = peak+k*Math.PI; }
      high = Math.max(high,v);
    }
  }
  return [low,high,atMin];
}

// For a tilted start pose, world axes may fail even for touching plates.
// Test actual mesh-local axes in both frames. Each coefficient row has
// (constant, cos, sin) terms in x/y/z for the SAME vertex. Projection
// commutes with evaluation. Only a full-interval gap certifies clearance.
function tiltedGap(a,b,start,end) {
  if (!b.localAxes) {
    const frame=b.mesh.matrixWorld;
    b.localAxes=axes.map(n=>n.clone().transformDirection(frame))
      .filter(n=>Number.isFinite(n.lengthSq()) && n.lengthSq()>.99 &&
        Math.max(Math.abs(n.x),Math.abs(n.y),Math.abs(n.z)) < 1-1e-12);
  }
  const project=(p,n)=>p.coords[0].map((row,i)=>row.map((x,j)=>
    n.x*x+n.y*p.coords[1][i][j]+n.z*p.coords[2][i][j]));
  for(const n of b.localAxes){
    const [lo,hi]=range(project(b,n),0,0);
    const [min,max]=range(project(a,n),start,end);
    if(max<=lo+epsilon || hi<=min+epsilon)return true;
  }
  return false;
}

// A finite set of extra candidate normals in the plane of the hinge.
// Each candidate uses exact extrema over the entire subarc, not pose samples.
function hingeGap(a,b,start,end) {
  const axis=a.hinge;
  if(!axis)return false;
  const radial=axes.find(n=>Math.abs(axis.dot(n))<.8).clone().cross(axis).normalize();
  const tangent=axis.clone().cross(radial);
  const project=(p,n)=>p.coords[0].map((row,i)=>row.map((x,j)=>
    x*n.x+p.coords[1][i][j]*n.y+p.coords[2][i][j]*n.z));
  for(let i=0;i<36;i++){
    const t=i*Math.PI/36;
    const n=radial.clone().multiplyScalar(Math.cos(t)).addScaledVector(tangent,Math.sin(t));
    const [lo,hi]=range(project(b,n),0,0);
    const [min,max]=range(project(a,n),start,end);
    if(max<=lo+epsilon||hi<=min+epsilon)return true;
  }
  return false;
}

function unresolved(a,b,start,end,finish=end) {
  for (let k=0;k<3;k++) {
    const away = (p,q,lo,hi) => {
      const [min,max] = range(p.coords[k],lo,hi);
      return max <= q.bounds[k][0]+epsilon || q.bounds[k][1] <= min+epsilon;
    };
    if (away(a,b,start,end) || away(b,a,-end,-start)) return null;
  }
  // In the frame R(finish - t), the moving body is constant at R(finish).
  // The fixed body sweeps [finish-end,finish-start]. Each axis below
  // certifies separation for this entire interval, including both ends.
  a.finalBounds ??= a.coords.map(row => range(row,finish,finish));
  for (let k=0;k<3;k++) {
    const [lo,hi]=range(b.coords[k],finish-end,finish-start);
    const [min,max]=a.finalBounds[k];
    if (hi<=min+epsilon || max<=lo+epsilon) return null;
  }
  if (tiltedGap(a,b,start,end) || tiltedGap(b,a,-end,-start)) return null;
  if (end-start < Math.PI/12 && (hingeGap(a,b,start,end)||hingeGap(b,a,-end,-start)))return null;
  if (end-start < Math.PI/1024) return [start,end];
  const mid = (start+end)/2;
  return unresolved(a,b,start,mid,finish) ?? unresolved(a,b,mid,end,finish);
}

// A point strictly behind every outward triangle plane of a closed native
// plate or shaft is an interior witness. Sampling here can confirm intrusion;
// it is never used to certify clearance.
function solid(mesh) {
  const attr=mesh.geometry.attributes.position,index=mesh.geometry.index;
  const points=[],planes=[];
  const at=i=>new THREE.Vector3().fromBufferAttribute(attr,index?index.getX(i):i).applyMatrix4(mesh.matrixWorld);
  for(let i=0;i<(index?.count ?? attr.count);i+=3) {
    const a=at(i),b=at(i+1),c=at(i+2);
    const n=b.clone().sub(a).cross(c.clone().sub(a));
    if(n.lengthSq()<1e-16)continue;
    n.normalize();
    planes.push(new THREE.Plane(n,-n.dot(a)));
    points.push(a,a.clone().add(b).add(c).divideScalar(3));
  }
  if(points.length)points.unshift(points.reduce((sum,p)=>sum.add(p),new THREE.Vector3()).divideScalar(points.length));
  const unique=new Map();
  for (const plane of planes) {
    const key=[...plane.normal.toArray(),plane.constant].map(x=>x.toFixed(9)).join(",");
    unique.set(key,plane);
  }
  return {planes,searchPlanes:[...unique.values()],points};
}

function intrusion(p,q,pivot,axis,angle,displacement) {
  const a=solid(p.mesh),b=solid(q.mesh);
  if(!a.points.length || !b.points.length)return null;
  for(let k=0;k<=32;k++) {
    const t=k/32;
    const rotation=new THREE.Quaternion().setFromAxisAngle(axis,angle*t);
    const shift=displacement ? displacement.clone().multiplyScalar(t) :
      pivot.clone().sub(pivot.clone().applyQuaternion(rotation));
    const matrix=new THREE.Matrix4().makeRotationFromQuaternion(rotation).setPosition(shift);
    const candidate=a.points[0].clone().applyMatrix4(matrix).lerp(b.points[0],.5);
    const constraints=[...a.searchPlanes.map(h=>h.clone().applyMatrix4(matrix)),...b.searchPlanes];
    // Project toward the interior of both closed solids. The solver may miss
    // a thin overlap. Only an independently verified strict witness counts.
    for(let iteration=0;iteration<24;iteration++){
      for(const plane of constraints){
        const excess=plane.distanceToPoint(candidate)+4e-6;
        if(excess>0)candidate.addScaledVector(plane.normal,-excess);
      }
    }
    const local=candidate.clone().applyMatrix4(matrix.clone().invert());
    if(a.planes.every(h=>h.distanceToPoint(local)<-1e-6) &&
       b.planes.every(h=>h.distanceToPoint(candidate)<-1e-6))return t;
    for(const [src,dst,sign] of [[a,b,1],[b,a,-1]]) {
      for(const point of src.points) {
        const v=point.clone();
        if(displacement)v.addScaledVector(displacement,sign*t);
        else v.sub(pivot).applyAxisAngle(axis,sign*angle*t).add(pivot);
        if(dst.planes.length && dst.planes.every(plane=>plane.distanceToPoint(v)<-1e-6))return t;
      }
    }
  }
  return null;
}

// A branch quarter-turn and a rigid editor rotation use the same native
// pivot/axis. For translation the support interval of each vertex is linear.
const deg = t => t * 180 / Math.PI;
const bounded = v => Number(v.toPrecision(7));
const percent = value => (value * 100).toFixed(2).replace(/\.?0+$/u, "");
const describe = (state,part,zh=false) => '#' + state.mechanisms[part.i].id + ' ' + (part.port ? 'P'+part.port : zh ? '转轴' : 'shaft');

export function checkSweep(state, movingPart, pivot, axis, angle, displacement, ground, excluded = () => false) {
  const moving=[], fixed=[];
  const collision=state.rules?.collision!==false;
  function prepare(i,port,mesh){
    const coords=coefficients(mesh,pivot,axis);
    return {i,port,mesh,coords,hinge:axis,bounds:coords.map(row=>range(row,0,0))};
  }
  for (const [i,m] of state.mechanisms.entries()) {
    m.group.updateMatrixWorld(true);
    for (const [port,mesh] of solidMeshes(m.group)) {
      if (excluded(i,port)) continue;
      if(movingPart(i,port))moving.push(prepare(i,port,mesh));
      else if(collision)fixed.push({i,port,mesh});
    }
  }
  // Use the actual ground clearance; report the deepest moving vertex,
  // not the first offending piece. Preserve the Float32 mesh error allowance.
  let groundHit;
  if (ground) for (const part of moving) {
    const [low,, at] = displacement
      ? [part.bounds[2][0]+Math.min(0,displacement.z),0,displacement.z<0?1:0]
      : range(part.coords[2],0,angle);
    const z = low+pivot.z;
    const tolerance = Math.max(epsilon,2e-7*state.mechanisms[part.i].cubeSize);
    if (z < -tolerance && (!groundHit || z < groundHit.z)) groundHit = {part,z,at,tolerance};
  }
  if (groundHit) {
    const {part,z,at,tolerance}=groundHit, progress=displacement?at:(angle?at/angle:0);
    const enAt=displacement?percent(progress)+'% of the move':bounded(deg(at))+' deg into the turn';
    const zhAt=displacement?'行程 '+percent(progress)+'%':'转过 '+bounded(deg(at))+'°';
    return {code:"GROUND_PENETRATION",
      zh:`穿过基准平面：${describe(state,part,true)} 在${zhAt}时，最低点低于 z=0 达 ${bounded(-z)} 单位（数值容差 ${tolerance}）。`,
      en:`Ground penetration: ${describe(state,part)} falls ${bounded(-z)} units below z=0 at ${enAt} (mesh tolerance ${tolerance}).`,
      details:{movingModuleId:state.mechanisms[part.i].id,movingPort:part.port||null,lowestZ:z,groundTolerance:tolerance,travelFraction:progress,
        ...(displacement?{}:{travelAngleDeg:deg(at),turnAngleDeg:deg(angle)}),axis:axis.toArray()},
    };
  }
  if(!collision||!moving.length||!fixed.length)return null;
  // Enclose the entire path, including intermediate angular extrema. Only
  // disjoint boxes may bypass the original continuous narrow phase.
  const sweep=new THREE.Box3(),box=new THREE.Box3();
  for(const p of moving){
    if(!displacement)p.extent=p.coords.map(row=>range(row,0,angle));
    for(let k=0;k<3;k++){
      const [lo,hi]=(p.extent??p.bounds)[k],d=displacement?.getComponent(k)??0;
      sweep.min.setComponent(k,Math.min(sweep.min.getComponent(k),lo+Math.min(0,d)));
      sweep.max.setComponent(k,Math.max(sweep.max.getComponent(k),hi+Math.max(0,d)));
    }
  }
  sweep.translate(pivot).expandByScalar(epsilon);
  let count=0;
  for(const {i,port,mesh} of fixed){
    const geometry=mesh.geometry;
    if(!geometry.boundingBox)geometry.computeBoundingBox();
    if(box.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld).intersectsBox(sweep)){
      fixed[count++]=prepare(i,port,mesh);
    }
  }
  fixed.length=count;
  // Analytic self-clearance for the identical V5 halves. Within a quarter
  // turn each side lies in its own 90-degree wedge. The hub radius (6)
  // is less than the opposite shoulder's inner radius (6.1). At axial
  // depth d=6.1..8 the foot projects at most d-0.1 on the opposite side
  // normal, whereas the shoulder there starts at d+0.1 (16 mm interior template, uniformly
  // rescaled). Caps meet the side tips only on the boundary. This proof
  // applies exclusively to coaxial motion, never to distinct modules.
  const safeSelf=new Map();
  function coaxial(p){
    const m=state.mechanisms[p.i];
    if(displacement||!m.group.userData.solids||Math.abs(axis.dot(m.normal))<1-1e-12||
        pivot.clone().sub(m.position).cross(axis).lengthSq()>1e-18)return false;
    if(!p.port)return true; // pin is a body of revolution inside the flat seats
    const side=p.port<=2?1:-1,key=2*p.i+(side>0?1:0);
    if(!safeSelf.has(key)){
      const from=THREE.MathUtils.degToRad(m.l1Angle-m.l2Angle);
      const to=from+angle*side*Math.sign(axis.dot(m.normal));
      const center=Math.round(from/(2*Math.PI))*2*Math.PI;
      safeSelf.set(key,Math.max(Math.abs(from-center),Math.abs(to-center))<=Math.PI/2+1e-10);
    }
    return safeSelf.get(key);
  }
  for (const p of moving) {
    for (const q of fixed) {
      if(p.i===q.i && coaxial(p))continue;
      let unclear;
      if (displacement) {
        // Intersect the time intervals of positive overlap on all three axes.
        let lo=0,hi=1;
        for (let k=0;k<3;k++) {
          const d=displacement.getComponent(k);
          const left=q.bounds[k][0]-p.bounds[k][1]+epsilon;
          const right=q.bounds[k][1]-p.bounds[k][0]-epsilon;
          if (Math.abs(d)<1e-12) { if(left>=0 || right<=0) hi=-1; }
          else { lo=Math.max(lo,Math.min(left/d,right/d));hi=Math.min(hi,Math.max(left/d,right/d)); }
        }
        unclear=hi<=lo?null:translationInterval(p.mesh,q.mesh,displacement,epsilon);
      } else {
        if(p.extent.some(([lo,hi],k)=>hi<=q.bounds[k][0]+epsilon||lo>=q.bounds[k][1]-epsilon))continue;
        const interval=unresolved(p,q,0,angle);
        unclear=interval?.map(v=>angle?v/angle:0);
      }
      if (unclear) {
        const t=displacement?(unclear[0]+unclear[1])/2:intrusion(p,q,pivot,axis,angle,displacement);
        const subjectEn=describe(state,p)+" vs "+describe(state,q);
        const subjectZh=describe(state,p,true)+" 与 "+describe(state,q,true);
        const intervalText=unclear.map(percent);
        const bounds=intervalText.join("–");
        return {code:t===null?"CLEARANCE_UNCERTIFIED":"SOLID_PENETRATION",
          zh:t===null?`净空未证实：${subjectZh} 在行程 ${bounds}% 不能确认分离；尚无实体侵入证据。`:
            `实体侵入：${subjectZh} 在行程 ${percent(t)}% 出现三维网格实体内部重叠。`,
          en:t===null?`Unresolved clearance: ${subjectEn} cannot be certified separate at ${intervalText.join(" to ")}% of the move; penetration was not established.`:
            `Solid penetration: ${subjectEn} have a common interior point at ${percent(t)}% of the move.`,
          details:{movingModuleId:state.mechanisms[p.i].id,movingPort:p.port||null,fixedModuleId:state.mechanisms[q.i].id,
            fixedPort:q.port||null, movingShape:p.mesh.userData.shape, fixedShape:q.mesh.userData.shape, ...(t===null?{travelInterval:unclear}:{travelFraction:t})},
        };
      }
    }
  }
  return null;
}

export function checkPortSweep(state, branch, delta, idx) {
  if(state.rules?.ports===false)return null;
  const driver=state.mechanisms[idx];
  // P2 and P4 have identical sizes and rotate about the same shaft. When
  // their outward normals coincide their external contact patches coincide.
  const separation = driver.l1Angle-driver.l2Angle-180;
  const end = separation+(branch==="L1"?delta:-delta);
  const firstPeriod = Math.ceil((Math.min(separation,end)-1e-8)/360);
  const lastPeriod = Math.floor((Math.max(separation,end)+1e-8)/360);
  if (firstPeriod<=lastPeriod) {
    const root = (end>=separation?firstPeriod:lastPeriod)*360;
    const travel = Math.max(0,Math.min(1,(root-separation)/(end-separation)));
    const at = bounded(delta*travel);
    return {code:"COINCIDENT_PORT_FACES",
      zh:`同模块 P2/P4 禁止面重合：#${driver.id} 的 ${branch} 转动 ${at}° 时，P2 与 P4 的对接面完全重合。`,
      en:`Forbidden coincident P2/P4 faces on module #${driver.id} at ${at} deg of the ${branch} turn.`,
      details:{movingModuleId:driver.id,branch,ports:[2,4],travelFraction:travel,jointDeltaDeg:delta},
    };
  }
  return null;
}

export function checkBranchSweep(state, branch, delta, followers, ground, idx=state.activeIdx, excluded) {
  const error=checkPortSweep(state,branch,delta,idx);
  if(error)return error;
  const driver=state.mechanisms[idx];
  const moving=new Set(followers);
  return checkSweep(state,(i,p)=>moving.has(i) || (i===idx && p>0 && (p<=2?"L1":"L2")===branch),
    driver.position,driver.normal.clone().multiplyScalar(Math.sign(delta)),Math.abs(delta)*Math.PI/180,null,ground,excluded);
}

// With opposite angular velocities about parallel shafts, the distal branch
// translates by R(t)(B-A)-(B-A). Its vertex projections are harmonics too.
function translatedBounds(mesh,parent,child) {
  const d=child.center.clone().sub(parent.center);
  const radial=d.clone().addScaledVector(parent.axis,-parent.axis.dot(d));
  const tangent=parent.axis.clone().cross(d);
  const box=meshBounds(mesh);
  return axes.map((n,k)=>[box.min,box.max].map(v=>[
    v.getComponent(k)-n.dot(radial), n.dot(radial), n.dot(tangent)
  ]));
}

// R = parent rotation, T = distal translation, F = static. R/F is checked
// by checkBranchSweep. In T's frame R rotates about B. For T/F use exact
// projection ranges and subdivide only when separation remains undecided.
export function checkCounterTurn(state,moves,owner,childId,ground) {
  const child=moves[childId],parent=moves[child.parent];
  const childError=checkPortSweep(state,child.branch,child.delta,child.idx);
  if(childError)return childError;
  const axis=parent.axis.clone().multiplyScalar(Math.sign(parent.angle));
  const angle=Math.abs(parent.angle),A=parent.center,B=child.center;
  const relative=checkSweep(state,(i,p)=>owner(i,p)===child.parent,B,axis,angle,null,false,
    (i,p)=>![childId,child.parent].includes(owner(i,p)));
  if(relative)return relative;
  const translated=[],fixed=[];
  for(const [i,m] of state.mechanisms.entries()){
    m.group.updateMatrixWorld(true);
    for(const [p,mesh] of solidMeshes(m.group)){
      const id=owner(i,p);
      if(id!==undefined&&id!==childId)continue;
      const part={mesh,i,p};
      if(id===undefined){
        part.box=meshBounds(mesh);
        fixed.push(part);
      }else{
        part.coords=translatedBounds(mesh,parent,child);
        const [z,,at]=range(part.coords[2],Math.min(0,parent.angle),Math.max(0,parent.angle));
        if(ground&&z < -Math.max(epsilon,2e-7*m.cubeSize))return {
          code:'GROUND_PENETRATION',zh:'联动平移支链穿过基准面。',en:'Translated branch penetrates ground.',
          details:{movingModuleId:m.id,movingPort:p,lowestZ:z,travelFraction:at/parent.angle}};
        translated.push(part);
      }
    }
  }
  const d=B.clone().sub(A),along=axis.clone().multiplyScalar(axis.dot(d));
  const radial=d.clone().sub(along);
  function support(part,o,n){
    const pos=part.mesh.geometry.attributes.position;
    let max=-Infinity;
    const v=new THREE.Vector3();
    for(let k=0;k<pos.count;k++)max=Math.max(max,v.fromBufferAttribute(pos,k).applyMatrix4(part.mesh.matrixWorld).sub(o).dot(n));
    return max;
  }
  let budget=50000;
  function clear(t,f,l,r,depth){
    if(--budget<0)return false;
    for(let k=0;k<3;k++){
      const [lo,hi]=range(t.coords[k],parent.angle>0?l:-r,parent.angle>0?r:-l);
      if(hi<=f.box.min.getComponent(k)+epsilon||lo>=f.box.max.getComponent(k)-epsilon)return true;
    }
    const mid=(l+r)/2;
    // Choose a fixed separating direction for this interval. Along that
    // direction the minimum projected shaft separation occurs at an endpoint.
    const n=d.clone().applyAxisAngle(axis,mid);
    if(n.lengthSq()>1e-16){
      n.normalize();
      const minGap=along.dot(n)+radial.lengthSq()/d.length()*Math.cos((r-l)/2);
      if(support(f,A,n)+support(t,B,n.clone().negate())<=minGap+epsilon)return true;
    }
    return depth<18&&clear(t,f,l,mid,depth+1)&&clear(t,f,mid,r,depth+1);
  }
  if(state.rules?.collision===false)return null;
  for(const t of translated)for(const f of fixed)if(!clear(t,f,0,angle,0))return {
    code:budget<0?'BATCH_CHECK_BUDGET':'BATCH_CLEARANCE_UNCERTIFIED',
    zh:'无法确认联动平移与固定件全程分离。',en:'Insufficient clearance certificate for translated branch.',
    details:{movingModuleId:state.mechanisms[t.i].id,fixedModuleId:state.mechanisms[f.i].id,ports:[t.p,f.p]}};
  return null;
}

/** Certify simultaneous angular sweeps in *world* coordinates against each other.
 * Both angles use the same normalized progress. Unresolved overlap fails closed. */
export function checkConcurrentSweeps(state, moves, owner) {
  if(state.rules?.collision===false)return null;
  if(moves.length<2)return null;
  const meshes=moves.map(()=>[]);
  for (const [idx,m] of state.mechanisms.entries()) {
    m.group.updateMatrixWorld(true);
    const parts=solidMeshes(m.group);
    for (const [port,mesh] of parts) {
      const id=owner(idx,port);
      if(id===undefined) continue;
      if(moves[id].parent!==undefined){
        const parent=moves[moves[id].parent];
        meshes[id].push({moduleId:m.id,port,coords:translatedBounds(mesh,parent,moves[id]),angle:parent.angle});
        continue;
      }
      const {center,axis,angle}=moves[id];
      const coords=coefficients(mesh,center,axis).map((vertices,k)=>
        vertices.map(([c,a,b])=>[c+center.getComponent(k),a,b]));
      meshes[id].push({moduleId:m.id,port,coords,angle});
    }
  }
  let budget=50_000;
  const extent=(part,k,lo,hi)=>range(part.coords[k],Math.min(lo*part.angle,hi*part.angle),Math.max(lo*part.angle,hi*part.angle));
  const unresolved=(a,b,lo,hi,depth)=>{
    if (--budget<0) return [lo,hi];
    for(let k=0;k<3;k++){
      const x=extent(a,k,lo,hi), y=extent(b,k,lo,hi);
      if(x[1]<=y[0]+epsilon || y[1]<=x[0]+epsilon) return null;
    }
    if(depth>=12) return [lo,hi];
    const mid=(lo+hi)/2;
    return unresolved(a,b,lo,mid,depth+1) ?? unresolved(a,b,mid,hi,depth+1);
  };
  for(let i=0;i<meshes.length;i++) for(let j=i+1;j<meshes.length;j++) {
    if(moves[i].parent===j||moves[j].parent===i)continue; // already checked in translating frame
    for(const a of meshes[i]) for(const b of meshes[j]){
      a.extent??=axes.map((_,k)=>extent(a,k,0,1));
      b.extent??=axes.map((_,k)=>extent(b,k,0,1));
      if(a.extent.some(([lo,hi],k)=>hi<=b.extent[k][0]+epsilon||lo>=b.extent[k][1]-epsilon))continue;
      const gap=unresolved(a,b,0,1,0);
      if(gap) return {
        code:budget<0?"BATCH_CHECK_BUDGET":"BATCH_CLEARANCE_UNCERTIFIED",
        en:budget<0?"Batch clearance check exceeded its budget; split the beat.":
          `Cannot certify simultaneous clearance between #${a.moduleId}/P${a.port} and #${b.moduleId}/P${b.port}.`,
        zh:budget<0?"同步扫掠超过计算预算，请拆拍。":
          `无法确认 #${a.moduleId}/P${a.port} 与 #${b.moduleId}/P${b.port} 的同步扫掠分离。`,
        details:{actions:[i+1,j+1],moduleIds:[a.moduleId,b.moduleId],ports:[a.port,b.port],progress:gap},
      };
    }
  }
  return null;
}

// Internal clearances were checked in the translating frame. Verify each
// vertex in the world frame, retaining both harmonics of the base correction.
export function checkRebasedSweep(state,moves,ids,angle,radial,tangent,ground){
  const outside=[],parts=[];
  for(const [idx,m] of state.mechanisms.entries()){
    m.group.updateMatrixWorld(true);
    const meshes=solidMeshes(m.group);
    for(const [port,mesh] of meshes){
      const box=meshBounds(mesh);
      if(!ids.has(idx)){outside.push({box,id:m.id});continue}
      const acts=x=>x.followers.includes(idx)||x.idx===idx&&port>0&&x.branch===(port<=2?'L1':'L2');
      const child=moves.find(x=>x.parent!==undefined&&acts(x)),parent=moves.find(x=>x.parent===undefined&&acts(x));
      let xyz,sign=1;
      if(child){
        const p=moves[child.parent];sign=Math.sign(p.angle);
        xyz=translatedBounds(mesh,p,child);
      }else if(parent){
        const {center,axis}=parent;sign=Math.sign(parent.angle);
        xyz=coefficients(mesh,center,axis).map((r,k)=>r.map(([c,a,b])=>[c+center.getComponent(k),a,b]));
      }else xyz=axes.map((_,k)=>[box.min,box.max].map(v=>[v.getComponent(k),0,0]));
      const bounds=xyz.map((rows,k)=>range(rows.map(([c,a,b])=>[
        c+radial.getComponent(k),a-radial.getComponent(k),sign*b-tangent.getComponent(k)]),0,angle));
      if(ground && bounds[2][0]<-Math.max(epsilon,2e-7*m.cubeSize))return {
        code:'GROUND_PENETRATION',zh:'换锚联动穿过基准面。',en:'Coordinated stance crosses ground.',
        details:{moduleId:m.id,port,lowestZ:bounds[2][0]}};
      parts.push({bounds,id:m.id,port});
    }
  }
  if(state.rules?.collision===false)return null;
  for(const a of parts)for(const b of outside){
    if(!a.bounds.some(([lo,hi],k)=>hi<=b.box.min.getComponent(k)+epsilon||lo>=b.box.max.getComponent(k)-epsilon))
      return {code:'BATCH_CLEARANCE_UNCERTIFIED',zh:'换锚联动与外部件净空未证实。',en:'External clearance not certified.',
        details:{moduleIds:[a.id,b.id],port:a.port}};
  }
  return null;
}
