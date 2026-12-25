import * as THREE from "three";
import {model} from "./FHB20Mesh.js";

// Files, matrices and commands stay in grid units. Legacy t=.125 calibrates to
// the 2 mm plate of the 20 mm assembly. The central core grows with panel width.
export const UNIT_MM = 20;
export function dimensions(side,t=.125){
  const depth=.8*t, width=side-2*depth;
  return {depth,width,diameter:width/2,pinLength:width/16};
}

const cache=new Map();
const hidden=new THREE.MeshBasicMaterial({visible:false});
// The CAD rings use 128 samples per revolution. For distant rendering
// collapse adjacent samples onto existing vertices, keeping the end points
// of each semicircle and all corners of the plate. Never used for SAT.
function distantIndex(name,points,index){
  const groups=new Map(),map=[];
  for(let j=0;j<points.length;j+=3){
    const [x,y,z]=points.slice(j,j+3);
    const ring=(a,b,r)=>Math.abs(Math.hypot(a,b)-r)<1e-5;
    let key;
    if(name==="pin"&&ring(x,y,4))key=[z,Math.atan2(y,x)];
    else if(x<=0&&((z===-8&&ring(x,y,7.9))||((z===-6.1||z===-.5)&&ring(x,y,6))))
      key=[z,Math.atan2(y,x)];
    else if(z>=0&&((x===8&&ring(y,z,7.9))||(x===6.1&&ring(y,z,6))))
      key=[x,Math.atan2(z,y)];
    map.push(j/3);
    if(!key)continue;
    const step=key[1]*16/Math.PI,slot=Math.round(step);
    const id=key[0]+"/"+(slot===-16?16:slot);
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id).push({i:j/3,error:Math.abs(step-slot)});
  }
  for(const group of groups.values()){
    const best=group.reduce((a,b)=>a.error<b.error?a:b);
    for(const {i} of group)map[i]=best.i;
  }
  const result=[];
  for(let j=0;j<index.length;j+=3){
    const a=map[index[j]],b=map[index[j+1]],c=map[index[j+2]];
    if(a!==b&&b!==c&&a!==c)result.push(a,b,c);
  }
  return result;
}

// In the port chart +u points into the elbow. Only the two free corners
// are clipped, by the circle swept about the joint (radius s/2).
export const SLOT_OFFSET=5.5/Math.SQRT2/UNIT_MM;
export function slotInside(u,v,side,depth=.1){
  return Math.max(Math.abs(u),Math.abs(v))<=side/2-depth+1e-6 &&
    Math.hypot(Math.min(u,0),v)<=side/2+1e-6;
}
function panel(side,width,lateral,distant){
  const R=side/2,h=width/2,alpha=Math.acos(h/R),angle=Math.PI/2-2*alpha;
  const steps=Math.min(48,Math.ceil(angle*(distant?7:30)));
  const arc=angle<=0?[[-h,h]]:Array.from({length:steps+1},(_,i)=>{
    const a=alpha+angle*i/steps;
    return [-Math.min(h,R*Math.cos(a)),Math.min(h,R*Math.sin(a))];
  });
  // Clockwise seen from +Z on the bottom plate. Mirror into the side.
  const outline=[...arc,[h,h],[h,-h],...arc.reverse().map(([x,y])=>[x,-y])];
  const n=outline.length,pts=[],idx=[];
  for(const z of [-R,-h])for(const [x,y] of outline){
    if(lateral)pts.push(-z,y,-x);else pts.push(x,y,z);
  }
  for(let i=0;i<n;i++){
    const j=(i+1)%n;
    idx.push(i,i+n,j,j,i+n,j+n);
    if(i>0&&i<n-1)idx.push(0,i,j,n,n+j,n+i);
  }
  if(lateral)idx.reverse();
  return [pts,idx];
}

function shape(name,side,width,distant=false) {
  let positions,index;
  if(name==="cap"||name==="side"){
    [positions,index]=panel(side,width,name==="side",distant);
  }else{
    const [points,original]=model[name];
    index=distant?distantIndex(name,points,original):original;
    positions=points.map(v=>v*width/16);
    if(name==="body"){
      index=index.slice();
      for(const lateral of [false,true]){
        const [pts,faces]=panel(side,width,lateral,distant),base=positions.length/3;
        positions.push(...pts);
        index.push(...faces.map(i=>i+base));
      }
    }
  }
  const g=new THREE.BufferGeometry();
  g.setAttribute("position",new THREE.Float32BufferAttribute(positions,3));
  g.setIndex(index);
  if(name==="body"||name==="pin"){
    const flat=g.toNonIndexed();flat.computeVertexNormals();
    // Smooth cylinders without averaging normals across the machined edges.
    const normals=flat.attributes.normal,groups=[],original=[];
    index.forEach((j,i)=>{
      const n=new THREE.Vector3().fromBufferAttribute(normals,i);
      (groups[j]??=[]).push(n);original.push(n);
    });
    index.forEach((j,i)=>{
      const n=new THREE.Vector3();
      for(const v of groups[j])if(v.dot(original[i])>(distant?.97:.98))n.add(v);
      n.normalize();normals.setXYZ(i,n.x,n.y,n.z);
    });
    return flat;
  }
  g.computeVertexNormals();
  return g;
}

function acquire(side,t){
  const key=side+"/"+t;
  let row=cache.get(key);
  if(!row){
    const dims=dimensions(side,t),parts={};
    for(const key of [...Object.keys(model),"cap","side"])parts[key]=shape(key,side,dims.width);
    row={parts,dims,materials:new Map(),uses:0};cache.set(key,row);
  }
  row.uses++;
  return {parts:row.parts,dims:row.dims,materials:row.materials,release(){
    if(--row.uses===0){
      cache.delete(key);
      for(const m of row.materials.values())m.dispose();
      for(const geometry of Object.values(row.parts))geometry.dispose();
    }
  }};
}

export function releaseModel(g){
  const free=g.userData.releaseModel;
  if(!free)return;
  delete g.userData.releaseModel;
  free();
  g.userData.frame.geometry.dispose();
  g.userData.frame.material.dispose();

}

// Four selectable plates remain separate for the existing port UI. Their
// material is invisible until highlighted. Only two L solids and the pin draw.
// The exact convex construction, never the hull across the elbow, drives SAT.
export function addAssembly(g,side,t,a,b,preview){
  const {parts,dims,materials,release}=acquire(side,t);
  const planes=[],solids=[],visualParts=[];
  const visible=(name,color)=>{
    const key=preview?-color:color;
    if(!materials.has(key))materials.set(key,new THREE.MeshStandardMaterial({
      color,roughness:name==="pin" ? .3 : .25,metalness:name==="pin" ? .6 : .3,transparent:preview,opacity:preview?.4:1,
      polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1,
    }));
    const m=new THREE.Mesh(parts[name],materials.get(key));
    if(!preview)m.userData.distantGeometry=()=>parts[name+"Far"]??=shape(name,side,dims.width,true);
    m.castShadow=m.receiveShadow=!preview;
    return m;
  };
  const pin=visible("pin",0x999999);
  const axle=new THREE.Group();axle.add(pin);g.add(axle);
  for(const [branch,degrees] of [a,b].entries()){
    const part=new THREE.Group(),first=1+2*branch;
    part.rotation.z=THREE.MathUtils.degToRad(degrees);
    const body=visible("body",branch?0xdd3b3b:0x3377dd);
    const attach=m=>{if(branch)m.rotation.y=Math.PI;part.add(m);};
    const names=branch?["平面3(顶面)","平面4(左面)"]:["平面1(底面)","平面2(右面)"];
    const meshes=[];
    for(const [name,offset] of [["cap",0],["side",1],["hub",0],["foot",0],["shoulder",1],["rib",1]]){
      const planeIndex=first+offset;
      const mesh=new THREE.Mesh(parts[name],hidden);
      mesh.userData={planeIndex,shape:name,isPreview:preview};attach(mesh);
      solids.push([planeIndex,mesh]);
      mesh.visible=name==="cap"||name==="side";
      if(name==="cap"||name==="side"){
        meshes.push(mesh);
        planes.push({mesh,planeIndex,planeName:names[offset],mechanismGroup:g,lPartGroup:part});
      }
    }
    attach(body);
    part.userData={basePlate:meshes[0],sidePlate:meshes[1],planeMeshes:meshes,
      planeNames:names,planeIndices:[first,first+1],body};
    g.add(part);
    g.userData[branch?"l2":"l1"]=part;
    visualParts.push({mesh:body,planeIndex:first});
  }
  solids.push([0,pin]);
  visualParts.push({mesh:pin,planeIndex:0});
  Object.assign(g.userData,{allPlanes:planes,solids,visualParts,releaseModel:release,
    cubeSize:side,thickness:t,plateDepth:dims.depth,armSize:dims.width,axisRadius:dims.diameter/2,
    isPreview:preview,model:"FHB20-v5",unitMM:UNIT_MM});
}

export function solidMeshes(group){
  return group.userData.solids??[...group.userData.allPlanes.map(p=>[p.planeIndex,p.mesh]),
    [0,group.children[1].children[0]]];
}

// GridHelper(size,size) shifts the origin by half a pitch for odd sizes.
export function referenceGrid(size){
  // Use short segments so the near plane cannot clip an entire row on
  // software WebGL when looking across the grid from close range.
  const half=size/2,limit=Math.floor(half),steps=Math.ceil(size);
  const vertices=new Float32Array((limit*2+1)*steps*12),colors=new Float32Array(vertices.length);
  let offset=0;
  for(let k=-limit;k<=limit;k++){
    const color=new THREE.Color(k?0x637e9a:0xb3c6de);
    for(let j=0;j<steps;j++){
      const a=j-half,b=Math.min(a+1,half);
      vertices.set([a,k,0,b,k,0,k,a,0,k,b,0],offset);
      for(let i=0;i<4;i++)color.toArray(colors,offset+3*i);
      offset+=12;
    }
  }
  const geom=new THREE.BufferGeometry();
  geom.setAttribute("position",new THREE.BufferAttribute(vertices,3));
  geom.setAttribute("color",new THREE.BufferAttribute(colors,3));
  const lines=new THREE.LineSegments(geom,new THREE.LineBasicMaterial({vertexColors:true,toneMapped:false}));
  lines.userData.pitchMM=UNIT_MM;
  return lines;
}
