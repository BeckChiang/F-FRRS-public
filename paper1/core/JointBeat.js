import {planarMoves,loadError} from "./MotionRules.js";
import * as THREE from "three";
import { checkRebasedSweep, checkBranchSweep, checkConcurrentSweeps, checkCounterTurn } from "./BranchMotion.js";
import {transformPoint} from "./SerialDrag.js";
import { normalizeAngleDeg } from "../utils/GeometryUtils.js";

const partBranch = port => port <= 2 ? "L1" : "L2";
const otherBranch = branch => branch === "L1" ? "L2" : "L1";
const fail = (code,zh,en,details={}) => ({code,zh,en,details});

function hasGround(state, idx, branch, chain) {
  return state.connections.some(({planeA:a,planeB:b}) => {
    const p=a.mechanismIndex === -1 ? b : b.mechanismIndex === -1 ? a : null;
    if (!p) return false;
    return p.mechanismIndex === idx ? partBranch(p.planeIndex) === branch :
      chain.collectedMechIndices.has(p.mechanismIndex);
  });
}

// Topological checks shared with the single-joint editor path; no pose writes.
export function inspectJointMotion(state, idx, branch, delta) {
  const m=state.mechanisms[idx], lead="#"+m.id+" "+branch, other=otherBranch(branch);
  const chain=state.getConnectionChain(idx,branch);
  const followers=[...chain.collectedMechIndices].filter(i=>i!==idx);
  const details={moduleId:m.id,branch,deltaDeg:delta};
  let error;
  if(state.motionModel && Math.abs(Math.abs(delta)-90)>1e-6)
    error=fail("QUARTER_TURN_REQUIRED",lead+" 只允许转动 ±90°。",lead+" allows only +/-90 deg in this motion model.",details);
  else if(hasGround(state,idx,branch,chain))
    error=fail("MOVING_BRANCH_LOCKED",lead+" 的随动支链连接基准面，请先换锚。",lead+" cannot move: its moving branch is anchored to the base plane.",details);
  else if(chain.collectedPlanes.some(p=>p.mechIdx===idx && partBranch(p.planeIdx)===other))
    error=fail("MOVING_BRANCH_LOCKED",lead+" 的随动支链形成闭环。",lead+" cannot move independently: its moving branch returns through the opposite joint.",details);
  else if(state.motionModel && (!followers.length || !hasGround(state,idx,other,state.getConnectionChain(idx,other))))
    error=fail("SUPPORT_REQUIRED",lead+" 缺少随动模块或固定支撑。",lead+" lacks a follower or an anchored stationary branch.",details);
  return {followers,error};
}

export function prepareJointBeat(state, actions, ground, movingFrame=false) {
  const indexById=new Map(state.mechanisms.map((m,i)=>[m.id,i]));
  const moves=[], bodyOwners=new Map();
  for (const [i,a] of actions.entries()){
    const idx=indexById.get(a.moduleId);
    if(idx===undefined) return {error:fail("MODULE_NOT_FOUND","批次中的模块不存在。","A batch module was not found.",{action:i+1,moduleId:a.moduleId})};
    const {followers,error}=inspectJointMotion(state,idx,a.joint,a.deltaDeg);
    if(error?.code==="MOVING_BRANCH_LOCKED"&&!movingFrame&&!state.motionModel&&actions.length>=4)
      return prepareAnchoredPairs(state,actions,ground);
    if(error)return {error:{...error,details:{...error.details,action:i+1}}};
    const driver=state.mechanisms[idx];
    moves.push({idx,branch:a.joint,delta:a.deltaDeg,angle:THREE.MathUtils.degToRad(a.deltaDeg),
      followers,center:driver.position.clone(),axis:driver.normal.clone(),
      startAngle:a.joint==="L1"?driver.l1Angle:driver.l2Angle,
      initial:followers.map(k=>({position:state.mechanisms[k].position.clone(),quaternion:state.mechanisms[k].group.quaternion.clone()})),
    });
  }
  // Infer directed containment from the stationary snapshot. Do not
  // depend on action order or scene ids. Only disjoint pairs may overlap.
  const conflict=(i,j,k)=>({error:fail('BATCH_BRANCH_CONFLICT',
    '共享支链须由一对嵌套、平行轴等量反转的关节驱动。',
    'Shared branches require a nested pair with cancelling angular velocities.',
    {actions:[i+1,j+1],moduleId:state.mechanisms[k].id})});
  const bodies=moves.map(m=>new Set([m.idx,...m.followers]));
  const paired=new Set();
  for(let i=0;i<moves.length;i++)for(let j=i+1;j<moves.length;j++){
    const common=[...bodies[i]].find(k=>bodies[j].has(k));
    if(common===undefined)continue;
    const [u,v]=bodies[i].has(moves[j].idx)?[i,j]:[j,i];
    const a=moves[u],b=moves[v];
    if(paired.has(i)||paired.has(j)||bodies[v].has(a.idx)||
       ![...bodies[v]].every(k=>bodies[u].has(k))||
       Math.abs(a.delta)!==Math.abs(b.delta)||!a.delta||Math.abs(a.delta)>180||
       a.axis.clone().multiplyScalar(a.angle).addScaledVector(b.axis,b.angle).length()>1e-10)
      return conflict(i,j,common);
    b.parent=u;
    paired.add(i);paired.add(j);
  }
  for(const [i,m] of moves.entries())if(m.parent===undefined){
    for(const k of bodies[i])bodyOwners.set(k,i);
  }
  // The inner driver's stationary half rides with the parent. Only its
  // driven half and distal followers translate.
  for(const [i,m] of moves.entries())if(m.parent!==undefined){
    for(const k of bodies[i])bodyOwners.set(k,i);
  }
  const owner=(idx,port)=>{
    const i=bodyOwners.get(idx);
    if(i===undefined) return undefined;
    const m=moves[i];
    return idx!==m.idx || (port>0 && partBranch(port)===m.branch) ? i : m.parent;
  };
  // All retained locks must be wholly fixed or travel under one rigid sweep.
  for (const {id,planeA:a,planeB:b} of state.connections){
    if(owner(a.mechanismIndex,a.planeIndex)!==owner(b.mechanismIndex,b.planeIndex))
      return {error:fail("BATCH_SUPPORT_CONFLICT","同拍动作会改变保留的连接或支撑，请拆拍。","A retained connection or support would move inconsistently; split the beat.",{connectionId:id})};
  }
  for(const [i,m] of moves.entries()){
    const skip=(idx,port)=>owner(idx,port)!==undefined && owner(idx,port)!==i;
    const error=m.parent!==undefined?checkCounterTurn(state,moves,owner,i,ground):checkBranchSweep(state,m.branch,m.delta,m.followers,ground,m.idx,skip);
    if(error)return {error:{...error,details:{...error.details,action:i+1}}};
    if(state.isInBothLoops(m.idx))return {error:fail("DOUBLE_LOOP_LOCK","双闭环模块不能转动。","A module in both loops cannot rotate.",{action:i+1,moduleId:state.mechanisms[m.idx].id})};
  }
  const error=checkConcurrentSweeps(state,moves,owner);
  return error ? {error} : {moves};
}

export function applyJointBeat(state,moves,progress) {
  const transfer=moves[0]?.transfer;
  const travel=transfer?Math.max(0,(progress-.7)/.3):0;
  if(transfer)progress=Math.min(1,progress/.7);
  const base=moves[0]?.baseShift;
  if(base)for(const [i,p] of base.initial)state.mechanisms[i].position.copy(p);
  for(const m of moves){
    const driver=state.mechanisms[m.idx], angle=m.startAngle+m.delta*progress;
    const value=progress===1?normalizeAngleDeg(angle):angle;
    if(m.branch==="L1")driver.l1Angle=value;
    else driver.l2Angle=value;
    driver.group.userData[m.branch.toLowerCase()].rotation.z=THREE.MathUtils.degToRad(value);
    // All transforms below use the beat-start snapshot, never a pose
    // modified earlier in the same tick.
    if(m.serial){
      if(m!==moves[0])continue;
      for(const [i,idx] of m.followers.entries()){
        const path=moves.filter(x=>x.followers.includes(idx));
        const body=state.mechanisms[idx],init=m.initial[i];
        body.position.copy(transformPoint(init.position,path,progress));
        body.group.position.copy(body.position);
        const q=body.group.quaternion.copy(init.quaternion);
        for(let j=path.length-1;j>=0;j--)
          q.premultiply(new THREE.Quaternion().setFromAxisAngle(path[j].axis,path[j].angle*progress));
        body.worldRotation.setFromQuaternion(q);
        body.normal.set(0,0,1).applyQuaternion(q).normalize();
      }
      continue;
    }
    if(m.parent!==undefined){
      const parent=moves[m.parent];
      const d=m.center.clone().sub(parent.center);
      const shift=d.clone().applyAxisAngle(parent.axis,parent.angle*progress).sub(d);
      for(const [k,idx] of m.followers.entries()){
        const follower=state.mechanisms[idx];
        follower.position.copy(m.initial[k].position).add(shift);
        follower.group.position.copy(follower.position);
      }
      continue;
    }
    const q=new THREE.Quaternion().setFromAxisAngle(m.axis,m.angle*progress);
    for(const [i,idx] of m.followers.entries()){
      if(moves.some(child=>moves[child.parent]===m&&child.followers.includes(idx)))continue;
      const mech=state.mechanisms[idx], init=m.initial[i];
      mech.position.copy(init.position).sub(m.center).applyQuaternion(q).add(m.center);
      mech.group.position.copy(mech.position);
      mech.group.quaternion.copy(init.quaternion).premultiply(q);
      mech.worldRotation.setFromQuaternion(mech.group.quaternion);
      mech.normal.set(0,0,1).applyQuaternion(mech.group.quaternion).normalize();
    }
  }
  if(base){
    const t=base.angle*progress;
    const delta=base.radial.clone().multiplyScalar(1-Math.cos(t)).addScaledVector(base.tangent,-Math.sin(t));
    if(transfer){
      const released=travel>0&&travel<1;
      const links=released?transfer.free:transfer.attached;
      if(state.connections!==links){
        state.connections=links;
        state._chainCache.clear();
        state._rebuildAdjList();
        state._topoVersion++;
      }
      delta.addScaledVector(transfer.shift,Math.min(1,travel));
    }
    for(const [i,initial] of base.initial){
      const m=state.mechanisms[i];
      // The support shift cancels exactly in the fixed frame. Avoid
      // subtracting two rounded displacements on every accepted step.
      if(base.fixed?.has(i)){
        m.position.copy(initial);
        if(transfer)m.position.addScaledVector(transfer.shift,Math.min(1,travel));
      }else m.position.add(delta);
      m.group.position.copy(m.position);
    }
  }
}

// A common translating frame is admissible only if every retained ground
// contact on the component follows the same pure translation in that frame.
function prepareAnchoredPairs(state,actions,ground) {
  const failure=()=>({error:fail('MOVING_BRANCH_LOCKED',
    '保留地锁的支链没有共同的保姿平移轨迹。','Anchored branches lack a common translation.')});
  const ids=new Set([state.mechanisms.findIndex(m=>m.id===actions[0].moduleId)]);
  for(let j=0;j<state.mechanisms.length;j++)for(const {planeA:a,planeB:b} of state.connections){
    const u=a.mechanismIndex,v=b.mechanismIndex;
    if(u>=0&&v>=0&&(ids.has(u)||ids.has(v))){ids.add(u);ids.add(v)}
  }
  if(!actions.every(a=>ids.has(state.mechanisms.findIndex(m=>m.id===a.moduleId))))return failure();
  const anchors=state.connections.flatMap(({planeA:a,planeB:b})=>a.mechanismIndex<0?[b]:b.mechanismIndex<0?[a]:[])
    .filter(a=>ids.has(a.mechanismIndex));
  if(anchors.length<2)return failure();
  const view=Object.create(state);
  view.connections=state.connections.filter(({planeA:a,planeB:b})=>a.mechanismIndex>=0&&b.mechanismIndex>=0);
  view._adjList=new Map();view._chainCache=new Map();view._rebuildAdjList();
  const q=prepareJointBeat(view,actions,false,true);
  if(q.error)return q;
  const {moves}=q;
  const children=moves.filter(m=>m.parent!==undefined);
  if(children.length*2!==moves.length || !moves.every(m=>Math.abs(m.delta)===Math.abs(moves[0].delta)))return failure();
  const pairs=new Set();
  for(const a of anchors){
    const m=children.find(m=>m.idx===a.mechanismIndex&&partBranch(a.planeIndex)===m.branch || m.followers.includes(a.mechanismIndex));
    if(!m)return failure();
    pairs.add(m);
  }
  if(pairs.size<2)return failure();
  let radial,tangent;
  for(const m of pairs){
    const p=moves[m.parent],n=p.axis.clone().multiplyScalar(Math.sign(p.angle));
    const d=m.center.clone().sub(p.center),a=d.clone().addScaledVector(n,-n.dot(d)),b=n.clone().cross(d);
    if(radial&&(a.distanceTo(radial)>1e-8||b.distanceTo(tangent)>1e-8))return failure();
    radial=a;tangent=b;
  }
  const angle=Math.abs(moves[0].angle);
  const error=checkRebasedSweep(state,moves,ids,angle,radial,tangent,ground);
  if(error)return {error};
  const fixed=new Set([...pairs].flatMap(m=>[m.idx,...m.followers]));
  moves[0].baseShift={angle,radial,tangent,fixed,initial:[...ids].map(i=>[i,state.mechanisms[i].position.clone()])};
  return {moves};
}

// Check the swept geometry before changing the pose.
export function prepareCheckedBeat(state,actions,ground) {
  const plan=prepareJointBeat(state,actions,ground);
  if(plan.error)return plan;
  plan.planar=planarMoves(plan.moves);
  plan.error=loadError(state,plan.planar);
  return plan;
}
