import {releaseModel, dimensions} from "../utils/FHB20.js";
import * as THREE from "three";
import {
  createMechanism,
  legacyPose,
} from "../utils/GeometryUtils.js";
/**
 * 机构实体类
 * 封装了单个机构的几何、材质、位置、旋转、L角度等所有数据
 * 负责 Three.js 组的构建、更新、序列化/反序列化及资源清理
 */
export class Mechanism {
  /**
   * @param {object} config
   * @param {number} config.id - 唯一标识
   * @param {THREE.Vector3} config.position - 位置
   * @param {THREE.Euler} config.worldRotation - 世界旋转
   * @param {number} config.l1Angle - L1 角度（度）
   * @param {number} config.l2Angle - L2 角度（度）
   * @param {number} config.armSize - L零件边长
   * @param {number} config.thickness - L零件厚度
   * @param {number} config.cubeSize - 立方体边长
   * @param {number} config.axisRadius - 轴半径
   */
  constructor(config) {
    this.id = config.id || 1;
    this.position = config.position || new THREE.Vector3(0, 0, 0);
    this.worldRotation =
      config.worldRotation || new THREE.Euler(0, 0, 0, "XYZ");
    this.l1Angle = config.l1Angle || 0;
    this.l2Angle = config.l2Angle || 0;
    this.thickness = config.thickness || 0.125;
    this.cubeSize = config.cubeSize || 1;
    const dims=dimensions(this.cubeSize,this.thickness);
    this.armSize=dims.width;
    this.axisRadius=dims.diameter/2;
    this.group = null;
    this.normal = new THREE.Vector3(0, 0, 1)
      .applyEuler(this.worldRotation)
      .normalize();
    this._disposed = false;
    this._buildGroup();
  }

  /**
   * 构建 Three.js 组（内部调用）
   * 如果已有组则先释放
   */
  _buildGroup() {
    if (this.group) this.dispose();
    const {
      position,
      worldRotation,
      l1Angle,
      l2Angle,
      armSize,
      thickness,
      cubeSize,
      axisRadius,
    } = this;
    this.group = createMechanism(
      position,
      worldRotation,
      l1Angle,
      l2Angle,
      armSize,
      thickness,
      cubeSize,
      axisRadius,
      false
      // 不再传入圆角参数
    );
    this.group.userData.mechanismRef = this;
  }

  /**
   * 释放 Three.js 资源（几何体、材质）
   * 调用后不可再使用该实例
   */
  dispose() {
    if (this._disposed || !this.group) return;

    releaseModel(this.group);
    this.group = null;
    this._disposed = true;
  }

  // ==================== 序列化 ====================

  /**
   * 导出为纯对象（用于保存 JSON）
   * @returns {object}
   */
  toJSON() {
    if (!this.group) {
      // 如果已释放，仍可导出存档数据（但不包含实时旋转）
      const euler = this.worldRotation.clone();
      return {
        id: this.id,
        position: [this.position.x, this.position.y, this.position.z],
        worldRotation: [
          THREE.MathUtils.radToDeg(euler.x),
          THREE.MathUtils.radToDeg(euler.y),
          THREE.MathUtils.radToDeg(euler.z),
        ],
        l1Angle: this.l1Angle,
        l2Angle: this.l2Angle,
        armSize: this.armSize,
        thickness: this.thickness,
        cubeSize: this.cubeSize,
        axisRadius: this.axisRadius,
      };
    }

    const euler = new THREE.Euler().setFromQuaternion(
      this.group.quaternion,
      "XYZ"
    );
    return {
      id: this.id,
      position: [this.position.x, this.position.y, this.position.z],
      worldRotation: [
        THREE.MathUtils.radToDeg(euler.x),
        THREE.MathUtils.radToDeg(euler.y),
        THREE.MathUtils.radToDeg(euler.z),
      ],
      l1Angle: this.l1Angle,
      l2Angle: this.l2Angle,
      armSize: this.armSize,
      thickness: this.thickness,
      cubeSize: this.cubeSize,
      axisRadius: this.axisRadius,
    };
  }

  /**
   * 从纯对象恢复（静态工厂方法）
   * @param {object} data - 由 toJSON 生成的对象
   * @returns {Mechanism}
   */
  static fromJSON(data) {
    return new Mechanism({
      id: data.id,
      position: new THREE.Vector3(
        data.position[0],
        data.position[1],
        data.position[2]
      ),
      worldRotation: new THREE.Euler(
        THREE.MathUtils.degToRad(data.worldRotation[0]),
        THREE.MathUtils.degToRad(data.worldRotation[1]),
        THREE.MathUtils.degToRad(data.worldRotation[2]),
        "XYZ"
      ),
      l1Angle: data.l1Angle,
      l2Angle: data.l2Angle,
      armSize: data.armSize,
      thickness: data.thickness,
      cubeSize: data.cubeSize,
      axisRadius: data.axisRadius,
    });
  }

  /**
 * 从简化格式恢复（文件导入专用）
 * @param {object} data - { i, p, s, a, b, c, pose? }
 * @param {number} thickness - 旧格式的默认 L 厚度
 * @returns {Mechanism}
 */
  static fromSimplifiedJSON(data, thickness) {
    const {s:cubeSize,pose}=data;
    const {q,l2}=pose?{q:new THREE.Quaternion().fromArray(pose),l2:pose[5]}:
      legacyPose(...[data.a,data.b,data.c].map(v=>new THREE.Vector3(...v)));
    const t=pose?.[6]??thickness;
    const m=new Mechanism({id:data.i,position:new THREE.Vector3(...data.p),
      cubeSize,thickness:t,
      l1Angle:pose?.[4]??0,l2Angle:l2,worldRotation:new THREE.Euler().setFromQuaternion(q)});
    m.group.quaternion.copy(q);
    m.normal.set(0,0,1).applyQuaternion(q).normalize();
    m.group.updateMatrixWorld(true);
    return m;
  }
}
