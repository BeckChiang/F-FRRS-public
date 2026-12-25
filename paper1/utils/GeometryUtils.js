import {addAssembly} from "./FHB20.js";
// src/utils/GeometryUtils.js
import * as THREE from "three";

// ==================== 材质定义 ====================
// 这些材质可在机构创建时复用，但为了简化，每个机构独立创建，因为不同机构可能独立修改材质。
// 这里定义默认材质供创建函数使用，如果不需要共享，可在函数内部创建。

// ==================== 工具函数 ====================

export function normalizeAngleDeg(d) {
  const a=d%360;
  return a>180?a-360:a<=-180?a+360:a;
}

/**
 * 从四元数提取欧拉角（度），XYZ顺序
 */
export function quatToEulerDeg(q) {
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  return {
    x: normalizeAngleDeg(THREE.MathUtils.radToDeg(e.x)),
    y: normalizeAngleDeg(THREE.MathUtils.radToDeg(e.y)),
    z: normalizeAngleDeg(THREE.MathUtils.radToDeg(e.z)),
  };
}

/**
 * 计算从from到to的最短角度差（度）
 */
export function shortestAngleDelta(from, to) {
  return normalizeAngleDeg(to-from);
}

/**
 * 缓动函数：三次缓入缓出
 */
export function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * 格式化平面全称：N{机构ID}-P{平面索引}
 * ✅ 基准平面（mechIndex < 0）视为机构 0，输出 "N0-P{idx}"
 */
export function formatPlaneFull(mechIndex, planeIndex, mechanisms) {
  if (mechIndex < 0) {
    return `N0-P${planeIndex}`;
  }
  const id =
    mechanisms && mechanisms[mechIndex] ? mechanisms[mechIndex].id : "?";
  return `N${id}-P${planeIndex}`;
}

/**
 * 计算平面在世界空间中的中心点
 * @param {Mechanism} mech - 机构实例
 * @param {number} planeIndex - 平面索引 (1-4)
 * @returns {THREE.Vector3}
 */
export function getPlaneWorldCenter(mech, planeIndex) {
  // ✅ 基准平面：位置为原点
  if (!mech || !mech.group) {
    return new THREE.Vector3(0, 0, 0);
  }
  const half = mech.cubeSize / 2;
  const off = new THREE.Vector3();
  if (planeIndex === 1) off.set(0, 0, -half);
  else if (planeIndex === 2) off.set(half, 0, 0);
  else if (planeIndex === 3) off.set(0, 0, half);
  else if (planeIndex === 4) off.set(-half, 0, 0);

  const lAngle = planeIndex <= 2 ? mech.l1Angle : mech.l2Angle;
  const qL = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 0, 1),
    THREE.MathUtils.degToRad(lAngle)
  );
  off.applyQuaternion(qL);
  const qW = mech.group?.quaternion ?? new THREE.Quaternion().setFromEuler(mech.worldRotation);
  off.applyQuaternion(qW);
  off.add(mech.position);
  return off;
}

/**
 * 创建立方体线框（透明，用于指示）
 */
export function createCubeFrame(s) {
  const m = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const h=s/2, vertices=[];
  for(const a of [-h,h])for(const b of [-h,h]){
    vertices.push(-h,a,b,h,a,b, a,-h,b,a,h,b, a,b,-h,a,b,h);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute("position",new THREE.Float32BufferAttribute(vertices,3));
  const frame=new THREE.LineSegments(geometry,m);
  frame.visible=false;
  return frame;
}

// Keep the public argument order for existing generators and previews.
export function createMechanism(
  pos,
  rot,
  l1,
  l2,
  arm,
  thick,
  cube,
  axisR,
  preview = false
) {
  const g = new THREE.Group();
  g.position.copy(pos);
  g.rotation.copy(rot);

  const frame=createCubeFrame(cube);
  g.add(frame);
  g.userData.frame=frame;
  addAssembly(g,cube,thick,l1,l2,preview);
  return g;
}

// ==================== 简化格式导入/导出辅助 ====================

/**
 * 计算机构指定平面在世界坐标系中的单位法向量
 * 方向：从机构中心指向平面中心（即平面外法线方向）
 */
export function getWorldPlaneNormal(mech, planeIndex) {
  let local;
  if (planeIndex === 1) local = new THREE.Vector3(0, 0, -1); // 底面
  else if (planeIndex === 2) local = new THREE.Vector3(1, 0, 0); // 右面
  else if (planeIndex === 3) local = new THREE.Vector3(0, 0, 1); // 顶面
  else if (planeIndex === 4) local = new THREE.Vector3(-1, 0, 0); // 左面
  else return new THREE.Vector3(0, 0, 1);

  const lAngle = planeIndex <= 2 ? mech.l1Angle : mech.l2Angle;
  const qL = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 0, 1),
    THREE.MathUtils.degToRad(lAngle)
  );
  local.applyQuaternion(qL);

  const qW = mech.group
    ? mech.group.quaternion
    : new THREE.Quaternion().setFromEuler(mech.worldRotation);
  local.applyQuaternion(qW);

  return local.normalize();
}

// Recover a right-handed frame from legacy normals, orthogonalising
// the rounded P2 direction against the shaft before extracting rotation.
export function legacyPose(a,b,c){
  const z=a.clone().normalize().negate();
  const y=z.clone().cross(b).normalize();
  const x=y.clone().cross(z).normalize();
  const q=new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x,y,z)).normalize();
  return {q,l2:normalizeAngleDeg(THREE.MathUtils.radToDeg(Math.atan2(-c.dot(y),-c.dot(x))))};
}
