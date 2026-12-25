// Session settings. Structural locks and the registered docking validator stay mandatory.
export const defaults=Object.freeze({
  minRetention:70,combinedPairs:0,collective:true,prelock:true,connectorDemand:0,
  load:false,gravity:true,external:false,mass:1,force:0,limit:100,
  chain:true,plane:true,collision:true,ports:true,snap:true,grid:true,angles:true,dock:true,
  step:0.5,radius:0.06,angleStep:45,tolerance:4,gap:0.1
});
export const ranges={minRetention:[1,100],combinedPairs:[0,1000000],connectorDemand:[0,1e9],mass:[0,100000],force:[-100000,100000],limit:[0,100000],
  step:[0.001,100],radius:[0,1],angleStep:[1,180],tolerance:[0,45],gap:[0,1]};
export function validRules(p){
  return p && typeof p==="object"&&!Array.isArray(p)&&Object.keys(p).length>0&&
    Object.entries(p).every(([k,v])=>Object.hasOwn(defaults,k)&&(k!=="combinedPairs"||(Number.isInteger(v)&&(v===0||v>=3)))&&(ranges[k]?
      Number.isFinite(v)&&v>=ranges[k][0]&&v<=ranges[k][1]:typeof v==="boolean"));
}
export const resultant=r=>Math.abs((r.external?r.force:0)-(r.gravity?9.80665*r.mass:0));
// This setting models only the vertical resultant. A translation in XY or
// rotation about world Z preserves the height of every mass point. A curved
// path with equal endpoint heights does not necessarily have this property.
export const verticalAxis=axis=>axis&&Math.abs(axis.z)>0&&Math.hypot(axis.x,axis.y)<=1e-12*Math.abs(axis.z);
export const planarMoves=moves=>moves.length>0&&moves.every(m=>verticalAxis(m.axis));
// Quasistatic balance gives only the sum of all required vertical reactions.
// No mass distribution, pressure, friction coefficient or time law is specified.
export function loadAssessment(state,planar){
  const r=state.rules;
  if(!r?.load)return {};
  const equilibriumN=(r.gravity?9.80665*r.mass:0)-(r.external?r.force:0);
  return {loadAssessment:{
    mode:planar?"constant-height":"vertical-resultant",
    verticalLimitApplied:!planar,requiredNetReactionZN:equilibriumN,
    supportDistribution:"unknown",friction:"unknown",inertia:"unknown",bendingMoment:"unknown",
    driveCertified:false
  }};
}
export function loadError(state,planar=false){
  const r=state.rules;
  if(!r?.load||planar||resultant(r)<=r.limit)return null;
  const info=resultant(r).toFixed(3)+" N > "+r.limit+" N";
  return {code:"LOAD_LIMIT",details:{rule:"load",measuredN:resultant(r),limitN:r.limit,...loadAssessment(state,false)},zh:"设置的竖直静载估算超过上限 "+info,en:"Configured vertical static load exceeds limit "+info};
}
