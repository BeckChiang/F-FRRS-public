import * as T from 'three';
import {OrbitControls} from '../vendor/OrbitControls.js';
import {start,advance,matrix,contacts} from './experiment.js';
import {numbers} from './numbers.js';

const $=id=>document.getElementById(id);
const cases={
 A:['15a · First site','15a · 第一格位'], B:['15b · Second site','15b · 第二格位'],
 C:['S1 · Equal scales','S1 · 同尺度'],D:['4 · Mixed scales','4 · 混合尺度'],
 E:['4 · Wide gap','4 · 大间距'],F:['4 · Narrow gap','4 · 小间距'],G:['S1 · Bridge','S1 · 接桥'],
 Fig12:['12f–j · Corner transfer','12f–j · 转面送料'],Fig12k:['12k · Blocked corner','12k · 常规受阻'],
 Fig13c:['13c · Four fingers','13c · 四指展开'],arm:['17 · Arm assembly','17 · 机械臂装配'],
 pinch:['Two-finger contact poses','双指接触姿态'],small:['Level 1','尺度 1'],middle:['Level 2','尺度 2'],
 big:['Level 3','尺度 3'],fractal:['Multiscale arm','跨尺度机械臂'],travel:['V1 · Lateral travel','V1 · 横移'],yaw:['V2 · Body yaw','V2 · 躯干偏航']
};
let zh=navigator.language.startsWith('zh'),s,job,i=0,busy=false;
const tr=(a,b)=>zh?b:a,select=$('case'),view=$('view');
const scene=new T.Scene(),cam=new T.OrthographicCamera(-1,1,1,-1,.01,1500);
cam.up.set(0,0,1);scene.background=new T.Color(0xfafcfe);
const ren=new T.WebGLRenderer({antialias:true});
ren.setPixelRatio(Math.min(devicePixelRatio,2));view.append(ren.domElement);
const orbit=new OrbitControls(cam,ren.domElement);
scene.add(new T.HemisphereLight(0xffffff,0xc4d5e6,2));
const sun=new T.DirectionalLight(0xffffff,2.4);sun.position.set(8,-10,16);scene.add(sun);
const grid=new T.GridHelper(100,100,0x8ca8c2,0xdfe7ef);
grid.rotation.x=Math.PI/2;grid.position.z=-.003;scene.add(grid);
let radius=5,poses=null,gallery=false;
const cube=new T.Mesh(new T.BoxGeometry(1,1,1),new T.MeshStandardMaterial({color:0x9c32cb}));
cube.position.set(3.5,9,14.125);cube.visible=false;scene.add(cube);
const highlights=[0xd88704,0x9c32cb].map(color=>new T.MeshStandardMaterial({color,roughness:.74}));
function focus(){
 for(const m of s.mechanisms){
  if(gallery)m.group.visible=$('all').checked||!job.visible||job.visible.includes(m.id);
 }
 fit();
}
$('all').onchange=focus;

function draw(){ren.render(scene,cam)}
function size(){
 const w=view.clientWidth,h=view.clientHeight,t=radius*Math.max(1,h/w);
 Object.assign(cam,{top:t,bottom:-t,right:t*w/h,left:-t*w/h});
 cam.updateProjectionMatrix();ren.setSize(w,h);draw();
}
function fit(){
 const box=new T.Box3();
 for(const m of s.mechanisms)if(m.group.visible)box.expandByObject(m.group);
 if(cube.visible)box.expandByObject(cube);
 box.getCenter(orbit.target);
 radius=Math.max(1.2,box.getSize(new T.Vector3()).length()*.53);
 cam.zoom=1;const direction=new T.Vector3(...(job.view||[50,-82,60])).normalize();
 cam.up.set(0,Math.abs(direction.z)>.999?1:0,Math.abs(direction.z)>.999?0:1);
 cam.position.copy(orbit.target).addScaledVector(direction,100);orbit.update();size();
}
orbit.addEventListener('change',draw);new ResizeObserver(size).observe(view);
const fmt=x=>String(+x.toFixed(6)).padStart(10);
function update(){
 const n=job.steps.length,edges=contacts(s),op=job.steps[i-1];
 $('position').textContent=i+' / '+n;
 $('num').max=n;$('num').value=i;$('next').disabled=i===n;$('back').disabled=!i;
 $('reject').hidden=!(select.value==='Fig12k'&&i===n);
 $('info').textContent=!op?tr('Initial pose','初始姿态'):op.turn?op.turn.map(([m,k,a])=>'#'+m+'  L'+k+'  '+(+a.toFixed(4))+'°').join('   '):
 op.join?tr('Dock ','接合 ')+op.join.map(e=>e.join('.')).join(' ↔ '):tr('Release #','解除 #')+op.release;
 if(gallery){
  $('position').textContent=select.value;
  $('info').textContent=tr('Static pose. Tables include all modules.','静态姿态。下表包含全部模块。')
   +(job.orange.length?tr(' Orange ',' 橙色 ')+job.orange.join(', ')+tr('.','。'):'')
   +(job.purple.length?tr(' Purple ',' 紫色 ')+job.purple.join(', ')+tr('.','。'):'')
   +(job.cube?tr(' Purple cube is a visual reference.',' 紫色立方体仅作位置参照。'):'');
 }
 $('counts').textContent=tr('Locks · matched / nominal','接锁 · 实配 / 名义')+'  ('+edges.length+')';
 $('locks').textContent=edges.map(e=>String(e.i).padStart(2)+'   '+(e.a.join('.')+' ↔ '+e.b.join('.')).padEnd(15)+e.pairs+' / '+4*e.cells).join('\n');
 $('matrix').textContent=matrix(s).map(r=>r.map(fmt).join(' ')).join('\n');
 $('coords').textContent=' ID          X          Y          Z\n'+s.mechanisms.map(m=>String(m.id).padStart(3)+' '+m.position.toArray().map(fmt).join(' ')).join('\n');
 draw();
}
function init(){
 cube.visible=!!job.cube;s?.destroy();s=start(job.initial,scene);i=0;
 for(const m of s.mechanisms){
  m.group.userData.frame.visible=false;
  if(gallery){
   const mat=job.orange.includes(m.id)?highlights[0]:job.purple.includes(m.id)?highlights[1]:null;
   if(mat)for(const {mesh,planeIndex}of m.group.userData.visualParts)if(planeIndex)mesh.material=mat;
   m.group.visible=$('all').checked||!job.visible||job.visible.includes(m.id);
  }
  if(select.value==='fractal'&&m.id<4)m.group.visible=false;
 }
}
async function jump(n,change=false){
 if(busy)return;
 busy=true;select.disabled=true;$('mode').disabled=true;$('status').textContent='';
 try{
  if(change&&gallery){
   job={...poses[select.value],steps:[]};init();fit();
  }else if(change){
   const response=await fetch('./scenes/'+select.value+'.json');
   if(!response.ok)throw Error(response.statusText);
   job=await response.json();init();fit();
  }
  const moving=Math.abs(n-i)>1;n=Math.min(job.steps.length,Math.max(0,Math.floor(n)||0));
  if(n<i)init();
  while(i<n){
   advance(s,job.steps[i]);i++;
   if(i%16===0){$('position').textContent=i+' / '+job.steps.length;await new Promise(resolve=>requestAnimationFrame(resolve))}
  }
  if(n===0||moving)fit();
  update();
 }catch(err){$('status').textContent=String(err);console.error(err)}
 finally{busy=false;select.disabled=false;$('mode').disabled=false}
}
function labels(refresh=true){
 $('mode').textContent=gallery?tr('Experiments','实验序列'):tr('Figure poses','按图浏览');
 $('alltext').textContent=tr('Show all modules','显示全部模块');
 $('allrow').hidden=!gallery;
 for(const id of ['num','go','back','next','reset'])$(id).hidden=gallery;
 document.documentElement.lang=zh?'zh':'en';
 const chosen=select.value||(gallery?Object.keys(poses)[0]:'Fig13c');
 select.replaceChildren(...(gallery?Object.keys(poses).map(key=>new Option(tr('Fig. ','图 ')+key,key)):Object.entries(cases).map(([id,p])=>new Option(tr(...p),id))));select.value=chosen;
 for(const [k,v]of Object.entries({
  title:['Multiscale motion','跨尺度运动'],lang:['中文','English'],reset:['Reset','复位'],back:['Previous','上一步'],next:['Next step →','下一步 →'],
  label:['Drag to orbit · Scroll to zoom','拖动旋转 · 滚轮缩放'],step:['STEP','步骤'],go:['Go','前往'],fit:['Fit','全景'],
  reject:['Test top contact','尝试顶部接合'],mtitle:['Connection matrix','连接矩阵'],xyz:['Module centers · cells','体心坐标 · 格'],
  arith:['§6.1 · Numerical checks','§6.1 · 数值复核']
 }))$(k).textContent=tr(...v);
 if(gallery)$('step').textContent=tr('FIGURE · VIEW','图号 · 视图序号');
 if(job&&refresh)update();
}
$('mode').onclick=async()=>{
 if(busy)return;
 if(!poses){
  $('mode').disabled=true;
  try{
   const res=await fetch('./poses.json');
   if(!res.ok)throw Error(res.statusText);
   poses=await res.json();
  }catch(e){$('status').textContent=String(e);return}
  finally{$('mode').disabled=false}
 }
 if(busy)return;
 gallery=!gallery;select.selectedIndex=-1;labels(false);await jump(0,true);
};
$('lang').onclick=()=>{zh=!zh;labels();math()};
select.onchange=()=>jump(0,true);$('reset').onclick=()=>jump(0);
$('next').onclick=()=>jump(i+1);$('back').onclick=()=>jump(i-1);
$('go').onclick=()=>jump(+$('num').value);$('fit').onclick=fit;
$('reject').onclick=()=>{try{contacts(s,[[1,4],[2,2]]);$('status').textContent='Unexpected contact'}catch(e){$('status').textContent=e.message}};
let data;
function math(){
 if(!$('math').open)return;
 data??=numbers();
 $('numbers').textContent=[tr('Matrices × posture pairs','矩阵 × 姿态对')+'   '+data.matrices+' × '+data.multiplicity,
 tr('Ordered pairs · diameters','有序对 · 直径')+'   '+data.ordered+' · '+data.max1+' / '+data.max2,
 tr('Pivot costs','换锚步数')+'   '+data.rods,tr('Residues','余类对')+'   '+data.residues].join('\n');
}
$('math').ontoggle=math;labels();jump(0,true);

