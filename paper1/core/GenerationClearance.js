import * as THREE from "three";

import {solidMeshes} from "../utils/FHB20.js";

// A part is one convex piece of the FHB20 construction. Never take the
// hull across the whole L: the concave pocket must stay usable.
const shapeCache = new WeakMap();


function direction(axis, directions) {
  if (axis.lengthSq() < 1e-20) return;
  axis.normalize();
  const first = axis.toArray().find(value => Math.abs(value) > 1e-9);
  if (first < 0) axis.negate();
  const key = axis.toArray().map(value => Math.round(value * 1e9)).join(",");
  if (!directions.has(key)) directions.set(key, axis);
}

function localShape(geometry) {
  if (shapeCache.has(geometry)) return shapeCache.get(geometry);
  const { index, attributes: { position } } = geometry;
  const points = new Map(), normals = new Map(), edges = new Map();
  const at = n => new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(n) : n);
  for (let i = 0; i < (index?.count ?? position.count); i += 3) {
    const a = at(i), b = at(i+1), c = at(i+2);
    for (const v of [a,b,c]) points.set(v.toArray().join(","),v);
    const ab = b.clone().sub(a), ac = c.clone().sub(a);
    direction(ab.clone().cross(ac), normals);
    direction(ab, edges);
    direction(ac, edges);
    direction(c.clone().sub(b), edges);
  }
  const shape = { points:[...points.values()], normals:[...normals.values()], edges:[...edges.values()] };
  shapeCache.set(geometry,shape);
  return shape;
}

// Compute exact extrema without retaining transformed vertex arrays for
// every solid. A snapshot keeps deferred SAT data consistent with its box.
class WorldPart {
  constructor(mesh,port,origin) {
    this.mesh=mesh;
    this.port=port;
    this.shape=localShape(mesh.geometry);
    this.matrix=mesh.matrixWorld.clone();
    this.origin=origin;
    this.bounds=new THREE.Box3();
    const v=new THREE.Vector3();
    for(const p of this.shape.points)this.bounds.expandByPoint(v.copy(p).applyMatrix4(this.matrix).sub(origin));
  }
  get points(){return this.ps??=this.shape.points.map(p=>p.clone().applyMatrix4(this.matrix).sub(this.origin))}
  get normals(){return this.ns??=this.shape.normals.map(n=>n.clone().transformDirection(this.matrix))}
  get edges(){return this.es??=this.shape.edges.map(e=>e.clone().transformDirection(this.matrix))}
}

function partsOf(mechanism,origin) {
  const {group}=mechanism;
  group.updateMatrixWorld(true);
  const parts=solidMeshes(group).map(([port,mesh])=>new WorldPart(mesh,port||null,origin));
  parts.bounds=new THREE.Box3();
  for(const part of parts)parts.bounds.union(part.bounds);
  return parts;
}

// Separating axis theorem with continuous time intervals for translation.
// Each independent axis clips the same interval of strict interior overlap.
export function overlapInterval(a,b,epsilon,velocity){
  let lo=0,hi=1;
  function separate(low,high,v){
    if(!v)return low>=0||high<=0;
    const l=low/v,h=high/v;
    lo=Math.max(lo,Math.min(l,h));hi=Math.min(hi,Math.max(l,h));
    return hi<=lo;
  }
  for(const k of ["x","y","z"]){
    if(separate(b.bounds.min[k]-a.bounds.max[k]+epsilon,b.bounds.max[k]-a.bounds.min[k]-epsilon,velocity?.[k]))return;
  }
  const axis=n=>{
    let l=Infinity,h=-Infinity,x=Infinity,y=-Infinity;
    for(const p of a.points){const r=p.dot(n);l=Math.min(l,r);h=Math.max(h,r)}
    for(const p of b.points){const r=p.dot(n);x=Math.min(x,r);y=Math.max(y,r)}
    return separate(x-h+epsilon,y-l-epsilon,velocity?.dot(n));
  };
  if(a.normals.some(axis)||b.normals.some(axis))return;
  const n=new THREE.Vector3();
  for (const u of a.edges) for (const v of b.edges) {
    n.crossVectors(u,v);
    if(n.lengthSq()>1e-18&&axis(n.normalize()))return;
  }
  return [lo,hi];
}

export function translationInterval(a,b,d,eps=1e-7){
  const origin=new THREE.Vector3();
  return overlapInterval(new WorldPart(a,null,origin),new WorldPart(b,null,origin),eps,d);
}

// Same-module coincident faces are forbidden even when the limiting motion
// merely touches. This matches the native branch-motion P2/P4 rule.
const tolerance = scale => 2e-7*Math.max(1,scale);
export function checkTranslations(modules,target) {
  const ends=new Map(target.map(m=>[m.i,new THREE.Vector3(...m.p)]));
  const parts=modules.map(m=>partsOf(m,new THREE.Vector3()));
  const v=modules.map(m=>ends.get(m.id).sub(m.position));
  const swept=parts.map((items,i)=>{
    const box=items.bounds.clone();
    return box.union(box.clone().translate(v[i]));
  });
  const relative=new THREE.Vector3();
  for(const [i,m] of modules.entries())for(let j=i+1;j<modules.length;j++){
    if(!swept[i].intersectsBox(swept[j]))continue;
    relative.subVectors(v[i],v[j]);
    if(relative.lengthSq()<1e-24)continue;
    for(const a of parts[i])for(const b of parts[j]){
      const interval=overlapInterval(a,b,1e-7,relative);
      if(interval)return {modules:[m.id,modules[j].id],ports:[a.port,b.port],interval};
    }
  }
  return null;
}

export function checkGeneration(candidate, existing, ground, cache=new Map()) {
  const { position, id, cubeSize, l1Angle, l2Angle } = candidate;
  const eps = tolerance(cubeSize);
  const parts=m=>{
    if(!cache.has(m))cache.set(m,partsOf(m,new THREE.Vector3()));
    return cache.get(m);
  };
  const moving=parts(candidate);
  if (ground) {
    const lowest = moving.reduce((a,b)=>b.bounds.min.z<a.bounds.min.z?b:a);
    const lowestZ = lowest.bounds.min.z;
    if (lowestZ < -eps) return {kind:"ground",id,port:lowest.port,lowestZ,tolerance:eps};
  }
  const separation = l1Angle-l2Angle-180;
  if (Math.abs(separation-360*Math.round(separation/360)) <= 1e-8) {
    return {kind:"internal",a:2,b:4,id,reason:"coincident-ports"};
  }
  // Plates in the same L and the shaft are mechanically joined by design.
  // The same wedge bound used by the coaxial sweep covers +/-90 degrees.
  if(Math.cos((l1Angle-l2Angle)*Math.PI/180)<-1e-12)
  for(const a of moving)if(a.port&&a.port<=2)for(const b of moving)if(b.port>2){
    if (overlapInterval(a,b,eps)) return {kind:"internal",a:a.port,b:b.port,id,reason:"solid-overlap"};
  }
  // Bounding spheres avoid decomposing distant existing modules. All native
  // solid vertices lie inside these spheres; the decorative frame is ignored.
  for (const other of existing) {
    const radius = Math.sqrt(3)*(cubeSize+other.cubeSize)/2 + tolerance(Math.max(cubeSize,other.cubeSize));
    if (position.distanceToSquared(other.group.position) > radius*radius) continue;
    const fixed=parts(other),epsPair=tolerance(Math.max(cubeSize,other.cubeSize));
    // Same strict interior test as the first three SAT axes, applied to
    // the union first. Face-only contact is common in dense assemblies.
    const aBox=moving.bounds,bBox=fixed.bounds;
    if(bBox.min.x-aBox.max.x+epsPair>=0||bBox.max.x-aBox.min.x-epsPair<=0||
       bBox.min.y-aBox.max.y+epsPair>=0||bBox.max.y-aBox.min.y-epsPair<=0||
       bBox.min.z-aBox.max.z+epsPair>=0||bBox.max.z-aBox.min.z-epsPair<=0)continue;
    for (const a of moving) for (const b of fixed) {
      if (overlapInterval(a,b,epsPair)) {
        return {kind:"module",a:a.port,b:b.port,id,otherId:other.id};
      }
    }
  }
  return null;
}

// One immutable frame per index. A cell exceeds the largest pair cutoff
// used by checkGeneration. Preserve insertion order for the first diagnostic.
export function frameChecker(items,ground=true){
  const cache=new Map(),all=[],cells=new Map();
  const size=items.length<128?0:2*items.reduce((s,m)=>Math.max(s,m.cubeSize??m.s),1);
  const cell=x=>Math.floor(x/size);
  return m=>{
    if(!size){
      const hit=checkGeneration(m,all,ground,cache);
      all.push(m);
      return hit;
    }
    const {x,y,z}=m.position,ix=cell(x),iy=cell(y),iz=cell(z);
    const neighbors=[];
    for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(let k=-1;k<=1;k++){
      const bucket=cells.get([ix+i,iy+j,iz+k].join(","));
      if(bucket)for(const index of bucket)neighbors.push(index);
    }
    neighbors.sort((a,b)=>a-b);
    const hit=checkGeneration(m,neighbors.map(i=>all[i]),ground,cache);
    const p=m.group.position,key=[cell(p.x),cell(p.y),cell(p.z)].join(",");
    if(!cells.has(key))cells.set(key,[]);
    cells.get(key).push(all.length);
    all.push(m);
    return hit;
  };
}
