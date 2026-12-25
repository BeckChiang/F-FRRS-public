// Manual experiments. Lengths are in minimum cells and angles in degrees.
import {Vector3} from 'three';
import {AppState} from './core/AppState.js';
import {prepareCheckedBeat,applyJointBeat} from './core/JointBeat.js';
import {defaults} from './core/MotionRules.js';
import {planeAxisDir1,buildConnectionMatrix} from './utils/ConnectionMatrix.js';
import {slotInside,SLOT_OFFSET} from './utils/FHB20.js';

function chart(s,[id,port]){
  if(!id) return {id,port,N:new Vector3(0,0,1),U:new Vector3(1,0,0),V:new Vector3(0,1,0),P:new Vector3(),size:0};
  const m=s.mechanisms.find(x=>x.id===id),size=m.cubeSize;
  const {axis:N,dir1:U}=planeAxisDir1(m,port);
  return {id,port,N,U,V:N.clone().cross(U),P:m.position.clone().addScaledVector(N,size/2),size,depth:m.thickness*.8};
}
const eps=1e-6;
function requireThat(test,code){if(!test)throw Error(code);}
function address(q,p){
  const d=p.clone().sub(q.P);
  return [d.dot(q.U),d.dot(q.V)];
}
// Test the intersection in local cell coordinates, including the curved edge
// on BOTH faces. The base occupies the infinite world XY grid.
function footprint(a,b,used){
  const d=b.P.clone().sub(a.P);
  requireThat(a.N.clone().add(b.N).length()<eps,'NORMAL');
  requireThat(Math.abs(d.dot(a.N))<eps,'FACE_GAP');
  requireThat(Math.min(Math.abs(a.U.dot(b.V)),Math.abs(a.U.dot(b.U)))<eps,'GRID_TWIST');
  const h=b.size/2;
  const [x,y]=address(a,b.P).map(i=>i+a.size/2-h);
  requireThat([x,y].every(i=>Math.abs(i-Math.round(i))<eps),'GRID_PHASE');
  let pairs=0,cells=0,valid=0;
  const offsets=[-SLOT_OFFSET,SLOT_OFFSET];
  for(let i=0;i<b.size;i++)for(let j=0;j<b.size;j++){
    const u=i+.5-h,v=j+.5-h;
    const center=b.P.clone().addScaledVector(b.U,u).addScaledVector(b.V,v);
    if(a.id&&address(a,center).some(k=>Math.abs(k)>=a.size/2))continue;
    for(const q of [a,b]){
      const key=[q.id,q.port,...address(q,center).map(k=>Math.round(k+q.size/2-.5))].join('/');
      requireThat(!used.has(key),'CELL_OCCUPIED');
      used.add(key);
    }
    cells++;
    let count=0;
    for(const du of offsets)for(const dv of offsets){
      const pos=center.clone().addScaledVector(b.U,du).addScaledVector(b.V,dv);
      if([a,b].every(q=>!q.id||slotInside(...address(q,pos),q.size,q.depth)))count++;
    }
    if(count>=3)valid++;
    pairs+=count;
  }
  requireThat(cells>0,'GRID_NO_AREA');
  return {pairs,cells,valid};
}
export function contacts(s,extra){
  const used=new Set(),edges=s.serialize().c;
  if(extra)edges.push({i:'+',a:extra[0],b:extra[1]});
  const rows=edges.map(({a,b,i})=>{
    const ends=[a,b].sort((x,y)=>x[0]-y[0]).map(x=>chart(s,x));
    return {i,a,b,...footprint(...ends,used)};
  });
  const strong=group=>{
    const sum=k=>group.reduce((t,r)=>t+r[k],0);
    return sum('valid')>0&&sum('pairs')>=.7*4*sum('cells');
  };
  for(const row of rows){
    const shared=end=>rows.filter(r=>[r.a,r.b].some(q=>q[0]===end[0]&&q[1]===end[1]));
    requireThat(strong([row])||[row.a,row.b].some(e=>e[0]&&strong(shared(e))),'INSUFFICIENT_PAIRS');
  }
  return rows;
}
export function matrix(s){return buildConnectionMatrix(s.mechanisms,s.connections);}
export function start(initial,scene){
  const state=new AppState({refPlane:{},addObject:g=>scene?.add(g),removeObject:g=>scene?.remove(g)});
  state.rules={...defaults};
  state.restore(initial,{exact:true});
  contacts(state);
  return state;
}
export function advance(s,step){
  if(step.turn){
    const actions=step.turn.map(([moduleId,k,deltaDeg])=>({moduleId,joint:'L'+k,deltaDeg}));
    const plan=prepareCheckedBeat(s,actions,true);
    if(plan.error)throw Error(plan.error.code+' '+plan.error.en);
    applyJointBeat(s,plan.moves,1);
    for(const m of s.mechanisms)m.group.updateMatrixWorld(true);
  }else if(step.join){
    contacts(s,step.join);
    const [a,b]=step.join.map(([id,planeIndex])=>({mechanismIndex:s.mechanisms.findIndex(x=>x.id===id),planeIndex}));
    requireThat(s.addConnection(a,b,false),'LOCK');
  }else{
    requireThat(s.connections.some(x=>x.id===step.release),'RELEASE');
    s.removeConnection(step.release,false);
  }
  return contacts(s);
}

