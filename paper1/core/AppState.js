// src/core/AppState.js
import * as THREE from "three";
import { Mechanism } from "./Mechanism.js";
import {computeNormals} from "../utils/ConnectionMatrix.js";
import { Connection } from "./Connection.js";
import { History } from "./History.js";
import { applyJointBeat } from "./JointBeat.js";
import {
  normalizeAngleDeg,
  easeInOutCubic,
  shortestAngleDelta,
} from "../utils/GeometryUtils.js";
import { renumberBySizeThenGraph } from "../utils/Renumber.js";

const FORMAT_COMMENT = [
  "文件格式说明 (v=1):",
  " v  版本号",
  " t  默认 L 零件厚度 thickness",
  " m  模块数组, 每个元素单行:",
  "    i  id",
  "    p  世界坐标 [x, y, z]",
  "    s  cubeSize 立方体边长",
  "    a  平面1法向量 - 世界坐标, 长度 = s",
  "    b  平面2法向量 - 世界坐标, 长度 = s",
  "    c  平面4法向量 - 世界坐标, 长度 = s",
  "    pose  [qx,qy,qz,qw,L1°,L2°,thickness]，优先保留双精度姿态",
  " c  连接数组, 每个元素单行:",
  "    i  连接 id",
  "    a  [机构 id, 平面索引]  机构 id = 0 表示基准平面",
  "    b  [机构 id, 平面索引]",
  " n  下一个可用的连接 id",
  " 缺少 pose 时的反算规则:",
  "   worldRotation  由平面1, 平面2法向量反算 - XYZ 顺序",
  "   l1Angle        恒为 0",
  "   l2Angle        由平面4法向量相对 -平面2法向量绕 -平面1法向量旋转角 - 右手规则 - 反算",
  "   FHB20-v5        1 unit = 20 mm, width = s - 1.6*t",
  "   axisRadius     = width / 4",
];

// 高亮材质（与原始一致）
// The pick plates share indexed vertices across sharp edges. Derive the
// normal per face for highlighting without changing the collision geometry.
function highlight(color){
  return new THREE.MeshStandardMaterial({
    color, flatShading:true, roughness:.74, metalness:0,
    emissive:color, emissiveIntensity:.14,
  });
}
const matChainL1 = highlight(0xd88704);
const matChainL2 = highlight(0x42ad18);
const matConnCyan = highlight(0x00abbf);
const matConnPurple = highlight(0x9c32cb);

export class AppState {
  constructor(sceneManager) {
    this.sceneManager = sceneManager;
    this.mechanisms = [];
    this.connections = [];
    this.activeIdx = -1;
    this.selectedPlaneData = null;
    this.highlightedFrameIndices = new Set();
    this.highlightedConnectionIds = new Set();
    this.chainHighlightedPlanesL1 = [];
    this.chainHighlightedPlanesL2 = [];
    this.selectedConnA = null;
    this.selectedConnB = null;
    this.connIdCounter = 1;
    this.highlightMeshes = [];
    this.history = new History(200);
    this._adjList = new Map();
    this._chainCache = new Map();
    this._topoVersion = 0;
    this._dirty = false;
    this._constraintDirty = false;
    this._updateScheduled = false;
    this._disposed = false;
    this._boundListeners = [];
    this.onUpdate = null;
    this._topoHighlightId = null;
    this._animEnabled = true;
    this._epoch = 0; // 状态纪元：每次 restore（撤销/重做/导入）自增，用于丢弃过期提交

    this.animState = {
      active: false,
      startTime: 0,
      duration: 400,
      progress: 0,
      initial: [],
      target: [],
      affectedIndices: [],
      hasL1: false,
      hasL2: false,
      onComplete: null,
      easing: "easeInOut",
      noConstraint: false,
      arcData: null,
      jointBeat: null,
      epoch: 0,
      completedEpoch: null,
    };
  }

  // ----- 机构管理（不变）-----
  addMechanism(mech, recordHistory = true) {
    this.mechanisms.push(mech);
    this.sceneManager.addObject(mech.group);
    if (this.mechanisms.length === 1) this.setActive(0);
    this._markDirty();
    if (recordHistory) this._saveState();
  }

  removeMechanism(idx, recordHistory = true) {
    if (idx < 0 || idx >= this.mechanisms.length) return;
    const mech = this.mechanisms[idx];
    this.sceneManager.removeObject(mech.group);
    mech.dispose();

    const toRemove = [];
    this.connections.forEach((c, i) => {
      if (c.planeA.mechanismIndex === idx || c.planeB.mechanismIndex === idx) {
        toRemove.push(i);
      }
    });
    for (let i = toRemove.length - 1; i >= 0; i--) {
      this.connections.splice(toRemove[i], 1);
    }
    for (const c of this.connections) {
      if (c.planeA.mechanismIndex > idx) c.planeA.mechanismIndex--;
      if (c.planeB.mechanismIndex > idx) c.planeB.mechanismIndex--;
    }

    // 清理指向被删机构的选择/选中状态（索引大于被删项的同步前移）
    if (this.selectedPlaneData) {
      if (this.selectedPlaneData.mechanismIndex === idx) this.selectedPlaneData = null;
      else if (this.selectedPlaneData.mechanismIndex > idx) this.selectedPlaneData.mechanismIndex--;
    }
    for (const key of ["selectedConnA", "selectedConnB"]) {
      const sel = this[key];
      if (!sel) continue;
      if (sel.mechanismIndex === idx) this[key] = null; // 网格已销毁，无需恢复材质
      else if (sel.mechanismIndex > idx) sel.mechanismIndex--;
    }

    this.mechanisms.splice(idx, 1);
    this._rebuildAdjList();
    this._chainCache.clear();
    this._topoVersion++;

    if (this.mechanisms.length === 0) {
      this.activeIdx = -1;
    } else {
      this.activeIdx = Math.min(this.activeIdx, this.mechanisms.length - 1);
      if (this.activeIdx < 0) this.activeIdx = 0;
    }
    this._markDirty();
    if (recordHistory) this._saveState();
  }

  setActive(idx) {
    if(this.chainHighlightedPlanesL1.length||this.chainHighlightedPlanesL2.length)
      this.clearConnectionChainHighlight();
    if (idx === -1 || idx >= this.mechanisms.length) {
      this.activeIdx = -1;
      this.selectedPlaneData = null;
      this._topoHighlightId = null;
      this._topoVersion++;
      this._markDirty();
      return;
    }
    this.activeIdx = idx;
    this.selectedPlaneData = null;
    this._topoHighlightId = this.mechanisms[idx].id; // 务必设置
    this._topoVersion++;
    this._markDirty();
  }

  // ----- 连接管理（不变）-----
  addConnection(planeA, planeB, recordHistory = true) {
    if (
      planeA.mechanismIndex === planeB.mechanismIndex &&
      planeA.planeIndex === planeB.planeIndex
    ) {
      return false;
    }
    const exists = this.connections.some(
      (c) =>
        (c.planeA.mechanismIndex === planeA.mechanismIndex &&
          c.planeA.planeIndex === planeA.planeIndex &&
          c.planeB.mechanismIndex === planeB.mechanismIndex &&
          c.planeB.planeIndex === planeB.planeIndex) ||
        (c.planeA.mechanismIndex === planeB.mechanismIndex &&
          c.planeA.planeIndex === planeB.planeIndex &&
          c.planeB.mechanismIndex === planeA.mechanismIndex &&
          c.planeB.planeIndex === planeA.planeIndex)
    );
    if (exists) return false;

    const conn = new Connection({
      id: this.connIdCounter++,
      planeA: { ...planeA },
      planeB: { ...planeB },
    });
    this.connections.push(conn);
    if(this.highlightedFrameIndices.size)this.clearConnectionChainHighlight();
    this._rebuildAdjList();
    this._chainCache.clear();
    this._topoVersion++;
    this._markDirty();
    if (recordHistory) this._saveState();
    return conn;
  }

  removeConnection(id, recordHistory = true) {
    const idx = this.connections.findIndex((c) => c.id === id);
    if (idx === -1) return;
    this.connections.splice(idx, 1);
    if(this.highlightedFrameIndices.size)this.clearConnectionChainHighlight();

    // ✅ 删除后重排编号 1..N，并重置计数器
    this._renumberConnections();

    // ✅ 清理可能指向已删除连接的选择状态
    this.highlightedConnectionIds.clear();
    if (this.selectedConnA) this.selectedConnA = null;
    if (this.selectedConnB) this.selectedConnB = null;

    this._rebuildAdjList();
    this._chainCache.clear();
    this._topoVersion++;
    this._markDirty();
    if (recordHistory) this._saveState();
  }

  // ----- 连接链查询（复制原始逻辑）-----
  getConnectionChain(startMechIdx, branch) {
    const key = `${startMechIdx}_${branch}`;
    if (this._chainCache.has(key)) {
      return this._chainCache.get(key);
    }
    const result = this._traverseChain(startMechIdx, branch === "L1" ? 0 : 2);
    this._chainCache.set(key, result);
    return result;
  }

  _traverseChain(start, side) {
    // One integer per port. Keep discovery and emission separate to preserve
    // the editor's highlight order when several paths reach the same module.
    const pending = [], queued = new Set(), emitted = new Set();
    const collectedPlanes = [], collectedMechIndices = new Set();
    const enqueue = (index, port) => {
      const key = 4 * index + port - 1;
      if (index < 0 || queued.has(key)) return;
      queued.add(key);
      pending.push(key);
    };
    const emit = (index, plane) => {
      if (!plane) return;
      const key = 4 * index + plane.planeIndex - 1;
      if (emitted.has(key)) return;
      emitted.add(key);
      collectedPlanes.push({mechIdx:index, planeIdx:plane.planeIndex, mesh:plane.mesh});
      collectedMechIndices.add(index);
    };
    enqueue(start, side + 1);
    enqueue(start, side + 2);
    for (let head = 0; head < pending.length; head++) {
      const key = pending[head], index = Math.floor(key / 4), port = key % 4 + 1;
      const planes = this.mechanisms[index]?.group.userData.allPlanes;
      if (!planes) continue;
      const first = !collectedMechIndices.has(index);
      emit(index, planes.find(p => p.planeIndex === port));
      if (index !== start && first) {
        for (const plane of planes) {
          enqueue(index, plane.planeIndex);
          emit(index, plane);
        }
      } else if (index === start) {
        const mate = port % 2 ? port + 1 : port - 1;
        emit(index, planes.find(p => p.planeIndex === mate));
        enqueue(index, mate);
      }
      for (const {planeA:a,planeB:b} of this._adjList.get(index) ?? []) {
        if (a.mechanismIndex === index && a.planeIndex === port) enqueue(b.mechanismIndex, b.planeIndex);
        else if (b.mechanismIndex === index && b.planeIndex === port) enqueue(a.mechanismIndex, a.planeIndex);
      }
    }
    return {collectedPlanes, collectedMechIndices};
  }

  // ----- 选择与高亮（完整）-----
  handleConnectionSelect(hit) {
    if (this.selectedConnA && this.selectedConnA.mesh === hit.mesh) {
      this.restoreMaterial(this.selectedConnA);
      this.selectedConnA = null;
      this._markDirty();
      return;
    }
    if (this.selectedConnB && this.selectedConnB.mesh === hit.mesh) {
      this.restoreMaterial(this.selectedConnB);
      this.selectedConnB = null;
      this._markDirty();
      return;
    }
    if (!this.selectedConnA) {
      const orig = hit.mesh.material;
      hit.mesh.material = matConnCyan.clone();
      hit.mesh.material.needsUpdate = true;
      this.selectedConnA = {
        mesh: hit.mesh,
        originalMaterial: orig,
        mechanismIndex: hit.mechanismIndex,
        planeIndex: hit.planeIndex,
      };
      this._markDirty();
      return;
    }
    if (!this.selectedConnB && this.selectedConnA.mesh !== hit.mesh) {
      const orig = hit.mesh.material;
      hit.mesh.material = matConnPurple.clone();
      hit.mesh.material.needsUpdate = true;
      this.selectedConnB = {
        mesh: hit.mesh,
        originalMaterial: orig,
        mechanismIndex: hit.mechanismIndex,
        planeIndex: hit.planeIndex,
      };
      this._markDirty();
      return;
    }
    this.clearConnectionSelection();
    const orig = hit.mesh.material;
    hit.mesh.material = matConnCyan.clone();
    this.selectedConnA = {
      mesh: hit.mesh,
      originalMaterial: orig,
      mechanismIndex: hit.mechanismIndex,
      planeIndex: hit.planeIndex,
    };
    this._markDirty();
  }

  restoreMaterial(sel) {
    if (sel && sel.mesh && sel.originalMaterial) {
      sel.mesh.material = sel.originalMaterial;
      sel.mesh.material.needsUpdate = true;
    }
  }

  /**
   * 把 mechanismIndex + planeIndex 解析为可高亮的平面 hit 对象。
   * mechanismIndex = -1 表示基准平面。
   * @returns {object|null} hit（含 mesh），找不到时返回 null
   */
  _resolvePlaneHit(side) {
    if (side.mechanismIndex === -1) {
      const base = this.sceneManager && this.sceneManager.refPlane;
      if (!base) return null;
      return {
        mesh: base,
        planeIndex: side.planeIndex,
        mechanismIndex: -1,
        isBasePlane: true,
      };
    }
    const mech = this.mechanisms[side.mechanismIndex];
    if (!mech || !mech.group) return null;
    const plane = (mech.group.userData.allPlanes || []).find(
      (p) => p.planeIndex === side.planeIndex
    );
    if (!plane) return null;
    return {
      mesh: plane.mesh,
      planeName: plane.planeName,
      planeIndex: plane.planeIndex,
      mechanismIndex: side.mechanismIndex,
      mechanismGroup: plane.mechanismGroup,
      lPartGroup: plane.lPartGroup,
    };
  }

  /**
   * 由已连接列表反选：在 3D 场景中高亮该连接的两个平面。
   * 再次点击同一条连接则取消选择（toggle）。
   * @param {number} connId - 连接 id
   * @returns {boolean} 是否处理成功
   */
  highlightConnectionById(connId) {
    const conn = this.connections.find((c) => c.id === connId);
    if (!conn) return false;

    const samePlane = (sel, side) =>
      sel &&
      sel.mechanismIndex === side.mechanismIndex &&
      sel.planeIndex === side.planeIndex;

    // 已选中该连接的两个平面 → 反选（取消高亮，恢复列表点击前的平面选择）
    if (
      (samePlane(this.selectedConnA, conn.planeA) &&
        samePlane(this.selectedConnB, conn.planeB)) ||
      (samePlane(this.selectedConnA, conn.planeB) &&
        samePlane(this.selectedConnB, conn.planeA))
    ) {
      this.clearConnectionSelection();
      this.highlightedConnectionIds.clear();
      if (this._connListPrevSel !== undefined) {
        this.selectedPlaneData = this._connListPrevSel;
        this._connListPrevSel = undefined;
      }
      this._markDirty();
      return true;
    }

    // 清空旧高亮，避免材质泄漏
    this.clearConnectionSelection();
    this.clearConnectionChainHighlight();
    this.clearHighlights();

    const hitA = this._resolvePlaneHit(conn.planeA);
    const hitB = this._resolvePlaneHit(conn.planeB);

    if (hitA && hitA.mesh) {
      const orig = hitA.mesh.material;
      hitA.mesh.material = matConnCyan.clone();
      hitA.mesh.material.needsUpdate = true;
      this.selectedConnA = {
        mesh: hitA.mesh,
        originalMaterial: orig,
        mechanismIndex: conn.planeA.mechanismIndex,
        planeIndex: conn.planeA.planeIndex,
      };
    }
    if (
      hitB &&
      hitB.mesh &&
      hitB.mesh !== (hitA && hitA.mesh) // 自环保护
    ) {
      const orig = hitB.mesh.material;
      hitB.mesh.material = matConnPurple.clone();
      hitB.mesh.material.needsUpdate = true;
      this.selectedConnB = {
        mesh: hitB.mesh,
        originalMaterial: orig,
        mechanismIndex: conn.planeB.mechanismIndex,
        planeIndex: conn.planeB.planeIndex,
      };
    }

    // 激活机构/拓扑高亮/操作面板跟随 planeA
    if (conn.planeA.mechanismIndex >= 0) {
      this.activeIdx = conn.planeA.mechanismIndex;
      const mech = this.mechanisms[conn.planeA.mechanismIndex];
      this._topoHighlightId = mech ? mech.id : null;
    }
    this._connListPrevSel = this.selectedPlaneData; // 记住反选前的状态，再次点击可恢复
    this.selectedPlaneData = hitA || null;

    this.highlightedConnectionIds.clear();
    this.highlightedConnectionIds.add(conn.id);
    this._markDirty();
    return true;
  }

  clearConnectionSelection() {
    if (this.selectedConnA) {
      this.restoreMaterial(this.selectedConnA);
      this.selectedConnA = null;
    }
    if (this.selectedConnB) {
      this.restoreMaterial(this.selectedConnB);
      this.selectedConnB = null;
    }
    this._markDirty();
  }

  clearHighlights() {
    for (const h of this.highlightMeshes || []) {
      if (h.mesh && h.original) {
        h.mesh.material = h.original;
        h.mesh.material.needsUpdate = true;
      }
    }
    this.highlightMeshes = [];
    this._markDirty();
  }

  clearConnectionChainHighlight() {
    for (const item of this.chainHighlightedPlanesL1) {
      if (item.mesh && item.original) {
        item.mesh.material = item.original;
        item.mesh.material.needsUpdate = true;
      }
    }
    this.chainHighlightedPlanesL1 = [];
    for (const item of this.chainHighlightedPlanesL2) {
      if (item.mesh && item.original) {
        item.mesh.material = item.original;
        item.mesh.material.needsUpdate = true;
      }
    }
    this.chainHighlightedPlanesL2 = [];
    this.highlightedFrameIndices.clear();
    this.highlightedConnectionIds.clear();
    this.updateAllFrames();
    this._markDirty();
  }

  /**
   * 高亮连接链（点击平面触发）
   * @param {object} hit - 包含 mechanismIndex 和 planeIndex 的对象
   */
  highlightConnectionChain(hit) {
    const idx = hit.mechanismIndex;
    const pi = hit.planeIndex;
    const mech = this.mechanisms[idx];
    if (!mech) return;

    // 清空旧高亮和选择状态
    this.clearHighlights();
    this.clearConnectionSelection();
    this.clearConnectionChainHighlight();

    // 设置当前激活状态
    this.activeIdx = idx;
    this.selectedPlaneData = hit;
    this._topoHighlightId = mech.id;
    this._markDirty();

    // 确定分支
    const branch = pi === 1 || pi === 2 ? "L1" : "L2";

    // 获取该分支的链（包含所有平面）
    const chain = this.getConnectionChain(idx, branch);
    const targetPlanes =
      chain.collectedPlanes.length > 0
        ? chain.collectedPlanes
        : mech.group.userData.allPlanes
            .filter((p) =>
              (branch === "L1" ? [1, 2] : [3, 4]).includes(p.planeIndex)
            )
            .map((p) => ({
              mechIdx: idx,
              planeIdx: p.planeIndex,
              mesh: p.mesh,
            }));

    // 应用高亮材质
    const chainMat = branch === "L1" ? matChainL1 : matChainL2;
    const highlightList =
      branch === "L1"
        ? this.chainHighlightedPlanesL1
        : this.chainHighlightedPlanesL2;

    for (const p of targetPlanes) {
      const orig = p.mesh.material;
      p.mesh.material = chainMat;
      p.mesh.material.needsUpdate = true;
      highlightList.push({ mesh: p.mesh, original: orig });
    }

    // 高亮该链中的所有机构帧（颜色按分支）
    const mechIndices =
      chain.collectedMechIndices.size > 0
        ? chain.collectedMechIndices
        : new Set([idx]);
    const frameColor = branch === "L1" ? 0xffc128 : 0x92ee44;
    for (const i of mechIndices) {
      this.highlightedFrameIndices.add(i);
      this.updateFrameForMech(i, frameColor, 0.9);
    }

    // 高亮该链中的所有连接边（可选）
    this.highlightedConnectionIds.clear();
    const ports=new Set(targetPlanes.map(p=>p.mechIdx+"/"+p.planeIdx));
    const matches=p=>p.mechanismIndex===-1||ports.has(p.mechanismIndex+"/"+p.planeIndex);
    for (const c of this.connections) {
      if (matches(c.planeA)&&matches(c.planeB)) {
        this.highlightedConnectionIds.add(c.id);
      }
    }

    // 更新所有帧的可见性
    this.updateAllFrames();
    this._markDirty();
  }

  updateFrameForMech(idx, color, opacity = 0.9) {
    const m = this.mechanisms[idx];
    if (!m) return;
    const frame = m.group.userData.frame;
    if (!frame) return;
    frame.material.color.setHex(color);
    frame.material.opacity = opacity;
    frame.material.transparent = true;
    frame.visible = true;
    frame.material.needsUpdate = true;
  }

  updateAllFrames() {
    for (let i = 0; i < this.mechanisms.length; i++) {
      if (this.highlightedFrameIndices.has(i)) continue;
      const m = this.mechanisms[i];
      const frame = m.group.userData.frame;
      if (!frame) continue;
      if (i === this.activeIdx) {
        frame.material.color.setHex(0xffffff);
        frame.material.opacity = 0.3;
        frame.visible = true;
      } else {
        frame.material.opacity = 0;
        frame.visible = false;
      }
      frame.material.needsUpdate = true;
    }
  }

  // ----- 约束（关系仅记录，不修改坐标）-----
  /**
   * 连接约束处理。
   * 连接（无论同尺寸还是不同尺寸）只表示拓扑关系，不影响机构实际坐标。
   * 此方法保留仅为兼容既有调用点，不再做任何坐标强制对齐。
   */
  applyConstraints() {
    //  intentionally empty：连接仅建立关系，不移动机构。
  }

  /**
   * 检测机构是否处于"双环锁定"状态：
   * 只有当该机构同时参与同一个回环，且在该环中同时使用了 L1（平面1/2）和 L2（平面3/4）时，才返回 true。
   */
  isInBothLoops(idx) {
    if (idx < 0 || idx >= this.mechanisms.length) return false;
    const n = this.mechanisms.length;
    if (n < 2) return false;

    // ✅ 基准平面的虚拟节点索引（紧随所有机构之后）
    const BASE_NODE = n;

    const adj = new Map();
    for (let i = 0; i <= n; i++) adj.set(i, []); // 节点 0..n（含基准平面）
    for (const c of this.connections) {
      const ra = c.planeA.mechanismIndex;
      const rb = c.planeB.mechanismIndex;
      // ✅ 把 -1 映射到 BASE_NODE，其他不变
      const a = ra === -1 ? BASE_NODE : ra;
      const b = rb === -1 ? BASE_NODE : rb;
      if (a === b) continue;
      if (!adj.has(a) || !adj.has(b)) continue;
      adj.get(a).push({ neighbor: b, plane: c.planeA.planeIndex });
      adj.get(b).push({ neighbor: a, plane: c.planeB.planeIndex });
    }

    const isL1 = (p) => p === 1 || p === 2;
    const isL2 = (p) => p === 3 || p === 4;

    const visited = new Set();
    const path = [];
    let found = false;

    function dfs(node, parent) {
      if (found) return;
      visited.add(node);
      path.push(node);

      for (const edge of adj.get(node) || []) {
        if (edge.neighbor === parent) continue;
        if (!visited.has(edge.neighbor)) {
          dfs(edge.neighbor, node);
          if (found) return;
        } else if (path.includes(edge.neighbor)) {
          const cycleStart = path.indexOf(edge.neighbor);
          const cycle = path.slice(cycleStart);
          if (cycle.includes(idx)) {
            const pos = cycle.indexOf(idx);
            const prevNode = cycle[(pos - 1 + cycle.length) % cycle.length];
            const nextNode = cycle[(pos + 1) % cycle.length];
            let planePrev = null,
              planeNext = null;
            for (const e of adj.get(idx) || []) {
              if (e.neighbor === prevNode) planePrev = e.plane;
              if (e.neighbor === nextNode) planeNext = e.plane;
            }
            if (planePrev !== null && planeNext !== null) {
              if (
                (isL1(planePrev) && isL2(planeNext)) ||
                (isL2(planePrev) && isL1(planeNext))
              ) {
                found = true;
                return;
              }
            }
          }
        }
      }
      visited.delete(node);
      path.pop();
    }

    dfs(idx, -1);
    return found;
  }

  getAffectedIndices(idx) {
    const visited = new Set();
    const queue = [idx];
    visited.add(idx);
    while (queue.length) {
      const cur = queue.shift();
      const conns = this._adjList.get(cur) || [];
      for (const c of conns) {
        let nb = -1;
        if (c.planeA.mechanismIndex === cur) nb = c.planeB.mechanismIndex;
        else if (c.planeB.mechanismIndex === cur) nb = c.planeA.mechanismIndex;
        if (nb !== -1 && !visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    return Array.from(visited);
  }

  // ----- 动画系统（不变）-----
  applyTargetState(target, affected, hasL1, hasL2) {
    for (let i = 0; i < affected.length; i++) {
      const idx = affected[i];
      const mech = this.mechanisms[idx];
      if (!mech) continue;
      const tgt = target[i];
      if (tgt.position) {
        mech.position.copy(tgt.position);
        mech.group.position.copy(mech.position);
      }
      if (tgt.quaternion) {
        mech.group.quaternion.copy(tgt.quaternion);
        mech.worldRotation.setFromQuaternion(mech.group.quaternion);
        mech.normal = new THREE.Vector3(0, 0, 1)
          .applyQuaternion(mech.group.quaternion)
          .normalize();
      }
      if (hasL1 && i === 0 && tgt.l1Angle !== undefined) {
        mech.l1Angle = normalizeAngleDeg(tgt.l1Angle);
        mech.group.userData.l1.rotation.z = THREE.MathUtils.degToRad(
          mech.l1Angle
        );
      }
      if (hasL2 && i === 0 && tgt.l2Angle !== undefined) {
        mech.l2Angle = normalizeAngleDeg(tgt.l2Angle);
        mech.group.userData.l2.rotation.z = THREE.MathUtils.degToRad(
          mech.l2Angle
        );
      }
    }
    this._markDirty();
    this.updateAllFrames();
  }

  startAnimation(
    init,
    target,
    affected,
    dur,
    hasL1,
    hasL2,
    onComplete,
    noConstraint = false,
    arcData = null
  ) {
    if (this.animState.jointBeat) throw new Error("A synchronized beat is active.");
    if (this.animState.active) {
      this.applyTargetState(
        this.animState.target,
        this.animState.affectedIndices,
        this.animState.hasL1,
        this.animState.hasL2
      );
      this.animState.active = false;
    }

    if (!this._animEnabled || dur <= 0) {
      this.applyTargetState(target, affected, hasL1, hasL2);
      if (onComplete) onComplete();
      return;
    }

    let changed = false;
    for (let i = 0; i < affected.length; i++) {
      const idx = affected[i];
      const initState = init[i];
      const tgt = target[i];
      if (initState.position.distanceTo(tgt.position) > 0) {
        changed = true;
        break;
      }
      if (!initState.quaternion.equals(tgt.quaternion)) {
        changed = true;
        break;
      }
      if (
        hasL1 &&
        i === 0 &&
        Math.abs(initState.l1Angle - tgt.l1Angle) > 0
      ) {
        changed = true;
        break;
      }
      if (
        hasL2 &&
        i === 0 &&
        Math.abs(initState.l2Angle - tgt.l2Angle) > 0
      ) {
        changed = true;
        break;
      }
    }
    if (!changed) {
      if (onComplete) onComplete();
      return;
    }

    const initCopy = init.map((s) => ({
      position: s.position.clone(),
      quaternion: s.quaternion.clone(),
      l1Angle: s.l1Angle !== undefined ? s.l1Angle : undefined,
      l2Angle: s.l2Angle !== undefined ? s.l2Angle : undefined,
    }));
    const tgtCopy = target.map((s) => ({
      position: s.position.clone(),
      quaternion: s.quaternion.clone(),
      l1Angle: s.l1Angle !== undefined ? s.l1Angle : undefined,
      l2Angle: s.l2Angle !== undefined ? s.l2Angle : undefined,
    }));

    for (let i = 0; i < initCopy.length; i++) {
      const initState = initCopy[i];
      const tgtState = tgtCopy[i];
      if (initState.l1Angle !== undefined && tgtState.l1Angle !== undefined) {
        let diff = tgtState.l1Angle - initState.l1Angle;
        while (diff > 180) {
          tgtState.l1Angle -= 360;
          diff -= 360;
        }
        while (diff < -180) {
          tgtState.l1Angle += 360;
          diff += 360;
        }
      }
      if (initState.l2Angle !== undefined && tgtState.l2Angle !== undefined) {
        let diff = tgtState.l2Angle - initState.l2Angle;
        while (diff > 180) {
          tgtState.l2Angle -= 360;
          diff -= 360;
        }
        while (diff < -180) {
          tgtState.l2Angle += 360;
          diff += 360;
        }
      }
    }

    this.animState.active = true;
    this.animState.startTime = performance.now();
    this.animState.duration = Math.max(20, dur);
    this.animState.progress = 0;
    this.animState.initial = initCopy;
    this.animState.target = tgtCopy;
    this.animState.affectedIndices = [...affected];
    this.animState.hasL1 = !!hasL1;
    this.animState.hasL2 = !!hasL2;
    this.animState.onComplete = onComplete || null;
    this.animState.easing = "easeInOut";
    this.animState.noConstraint = !!noConstraint;
    this.animState.arcData = arcData;
    this.animState.epoch = this._epoch;
    this.animState.completedEpoch = null;
  }

  startJointBeat(moves, duration) {
    const a=this.animState;
    if(a.active) throw new Error("A motion is active.");
    if(!this._animEnabled || duration<=0){
      applyJointBeat(this,moves,1);
      this._markDirty();
      this.updateAllFrames();
      this._saveState();
      return;
    }
    Object.assign(a,{active:true,jointBeat:moves,startTime:performance.now(),duration,
      progress:0,epoch:this._epoch,completedEpoch:null});
  }

  _finishJointBeat() {
    const a=this.animState;
    if(!a.jointBeat) return;
    const moves=a.jointBeat;
    a.jointBeat=null;
    a.active=false;
    if(a.epoch!==this._epoch || this._disposed) return;
    applyJointBeat(this,moves,1);
    a.progress=1;
    a.completedEpoch=a.epoch;
    this._markDirty();
    this.updateAllFrames();
    this._saveState();
  }

  cancelAnimation() {
    if (this.animState.jointBeat) {
      this._finishJointBeat();
      return;
    }
    if (this.animState.active) {
      this.applyTargetState(
        this.animState.target,
        this.animState.affectedIndices,
        this.animState.hasL1,
        this.animState.hasL2
      );
      this.animState.active = false;
      this.animState.completedEpoch = this.animState.epoch;
      if (this.animState.onComplete) {
        const cb = this.animState.onComplete;
        this.animState.onComplete = null;
        cb();
      }
    }
  }

  updateAnimation(now) {
    if (!this.animState.active) return;
    const elapsed = Math.max(0, now - this.animState.startTime);
    let raw = Math.min(elapsed / this.animState.duration, 1);
    const ease = easeInOutCubic(raw);
    if(this.animState.jointBeat){
      if(this.animState.epoch!==this._epoch || raw>=1) this._finishJointBeat();
      else {
        this.animState.progress=raw;
        applyJointBeat(this,this.animState.jointBeat,ease);
        this._markDirty();
      }
      return;
    }

    for (let i = 0; i < this.animState.affectedIndices.length; i++) {
      const idx = this.animState.affectedIndices[i];
      const mech = this.mechanisms[idx];
      if (!mech) continue;
      const init = this.animState.initial[i];
      const tgt = this.animState.target[i];

      let pos;
      if (this.animState.arcData) {
        const { center, axis, angle } = this.animState.arcData;
        const q = new THREE.Quaternion().setFromAxisAngle(axis, angle * ease);
        const off = init.position.clone().sub(center);
        off.applyQuaternion(q);
        pos = center.clone().add(off);
      } else {
        pos = new THREE.Vector3().lerpVectors(
          init.position,
          tgt.position,
          ease
        );
      }
      mech.position.copy(pos);
      mech.group.position.copy(mech.position);

      if (init.quaternion && tgt.quaternion) {
        const q = new THREE.Quaternion().slerpQuaternions(
          init.quaternion,
          tgt.quaternion,
          ease
        );
        mech.group.quaternion.copy(q);
        mech.worldRotation.setFromQuaternion(mech.group.quaternion);
        mech.normal = new THREE.Vector3(0, 0, 1)
          .applyQuaternion(mech.group.quaternion)
          .normalize();
      }

      if (i === 0) {
        if (
          this.animState.hasL1 &&
          init.l1Angle !== undefined &&
          tgt.l1Angle !== undefined
        ) {
          const a = init.l1Angle + (this.motionModel ? shortestAngleDelta(init.l1Angle,tgt.l1Angle) : tgt.l1Angle-init.l1Angle) * ease;
          mech.l1Angle = a;
          mech.group.userData.l1.rotation.z = THREE.MathUtils.degToRad(a);
        }
        if (
          this.animState.hasL2 &&
          init.l2Angle !== undefined &&
          tgt.l2Angle !== undefined
        ) {
          const a = init.l2Angle + (this.motionModel ? shortestAngleDelta(init.l2Angle,tgt.l2Angle) : tgt.l2Angle-init.l2Angle) * ease;
          mech.l2Angle = a;
          mech.group.userData.l2.rotation.z = THREE.MathUtils.degToRad(a);
        }
      }
    }

    this._markDirty();

    if (raw >= 1) {
      const epoch = this.animState.epoch;
      this.animState.active = false;
      this.animState.completedEpoch = epoch;
      this.applyTargetState(
        this.animState.target,
        this.animState.affectedIndices,
        this.animState.hasL1,
        this.animState.hasL2
      );
      if (!this.animState.noConstraint) this.applyConstraints();
      if (this.animState.onComplete) {
        const cb = this.animState.onComplete;
        this.animState.onComplete = null;
        cb();
      }
      // 仅当动画期间未发生撤销/重做时才提交状态，避免截断 redo 分支
      if (epoch === this._epoch) this._saveState();
    }
  }

  // ----- 辅助（不变）-----
  _rebuildAdjList() {
    this._adjList.clear();
    for (const c of this.connections) {
      const a = c.planeA.mechanismIndex;
      const b = c.planeB.mechanismIndex;
      if (!this._adjList.has(a)) this._adjList.set(a, []);
      if (!this._adjList.has(b)) this._adjList.set(b, []);
      this._adjList.get(a).push(c);
      this._adjList.get(b).push(c);
    }
  }

  /**
   * 重排所有连接的 id 为 1..N（按当前数组顺序）
   * 同时把 connIdCounter 重置为 N+1
   */
  _renumberConnections() {
    this.connections.forEach((c, i) => {
      c.id = i + 1;
    });
    this.connIdCounter = this.connections.length + 1;
  }

  _markDirty() {
    this._dirty = true;
    this._constraintDirty = true;
    if (!this._updateScheduled) {
      this._updateScheduled = true;
      requestAnimationFrame(() => {
        this._updateScheduled = false;
        if (this._dirty) {
          this._dirty = false;
          if (this.onUpdate) this.onUpdate();
        }
      });
    }
  }

  /**
   * 序列化当前状态（用于保存/撤销）
   * @returns {object} 包含机构和连接数据的纯对象
   */
  serialize() {
    const thickness =
      this.mechanisms.length > 0 ? this.mechanisms[0].thickness : 0.125;

    const mechanisms = this.mechanisms.map(m=>{
      const q=m.group?.quaternion??new THREE.Quaternion().setFromEuler(m.worldRotation);
      const [a,b,c]=computeNormals(m).map(v=>v.toArray());
      return {i:m.id,p:m.position.toArray(),s:m.cubeSize,a,b,c,
        pose:[...q.toArray(),m.l1Angle,m.l2Angle,m.thickness]};
    });

    const connections = this.connections.map((c) => {
      const mA =
        c.planeA.mechanismIndex === -1
          ? 0
          : this.mechanisms[c.planeA.mechanismIndex].id;
      const mB =
        c.planeB.mechanismIndex === -1
          ? 0
          : this.mechanisms[c.planeB.mechanismIndex].id;
      return {
        i: c.id,
        a: [mA, c.planeA.planeIndex],
        b: [mB, c.planeB.planeIndex],
      };
    });

    return {
      ...(this.motionModel ? {motion_model: this.motionModel} : {}),
      ...(this.contactModel ? {contact_model: this.contactModel} : {}),
      _: FORMAT_COMMENT,
      v: 1,
      t: thickness,
      m: mechanisms,
      c: connections,
      n: this.connIdCounter,
    };
  }

  restore(data, { exact = false } = {}) {
    if (data.contact_model != null && data.contact_model !== "unit-grid-v1") throw Error("不支持的接触模型");
    if (data.motion_model != null && (data.motion_model !== "anchored-branch-v1" || data.contact_model !== "unit-grid-v1"))
      throw Error("不支持的运动或接触模型");
    this.motionModel = data.motion_model;
    this.contactModel = data.contact_model;
    // 记录撤销前的选中上下文（按机构 id 记忆，重建后重新解析），尽量在恢复后还原
    const prevActiveId =
      this.activeIdx >= 0 && this.mechanisms[this.activeIdx]
        ? this.mechanisms[this.activeIdx].id
        : null;
    const prevSel = this.selectedPlaneData
      ? {
          mechId:
            this.selectedPlaneData.mechanismIndex >= 0 &&
            this.mechanisms[this.selectedPlaneData.mechanismIndex]
              ? this.mechanisms[this.selectedPlaneData.mechanismIndex].id
              : null,
          planeIndex: this.selectedPlaneData.planeIndex,
          isBase: this.selectedPlaneData.mechanismIndex === -1,
        }
      : null;

    // 清理旧机构
    for (const m of this.mechanisms) {
      this.sceneManager.removeObject(m.group);
      m.dispose();
    }
    this.mechanisms = [];
    this.connections = [];
    this.selectedPlaneData = null;
    this.selectedConnA = null;
    this.selectedConnB = null;
    this.highlightedFrameIndices.clear();
    this.highlightedConnectionIds.clear();
    this.chainHighlightedPlanesL1 = [];
    this.chainHighlightedPlanesL2 = [];
    this._adjList.clear();
    this._chainCache.clear();
    this._topoHighlightId = null;
    if(this.animState.jointBeat) {this.animState.jointBeat=null;this.animState.active=false;}
    this._epoch++; // 标记一次状态恢复，使动画完成时的过期提交失效

    // ===== 格式判断：旧格式含 data.mechanisms，新格式用 data.m =====
    const isLegacy = Array.isArray(data.mechanisms);

    if (isLegacy) {
      // ---------- 旧格式（兼容） ----------
      this.connIdCounter = data.nextConnId || 1;

      for (const md of data.mechanisms) {
        const mech = Mechanism.fromJSON(md);
        this.mechanisms.push(mech);
        this.sceneManager.addObject(mech.group);
      }

      for (const cd of data.connections) {
        const resolveIdx = (side) => {
          if (side.mechanismId === 0) return -1;
          const idx = this.mechanisms.findIndex(
            (m) => m.id === side.mechanismId
          );
          return idx === -1 ? null : idx;
        };
        const idxA = resolveIdx(cd.planeA);
        const idxB = resolveIdx(cd.planeB);
        if (idxA === null || idxB === null) {
          console.warn("连接缺少机构，跳过", cd);
          continue;
        }
        this.connections.push({
          id: cd.id,
          planeA: { mechanismIndex: idxA, planeIndex: cd.planeA.planeIndex },
          planeB: { mechanismIndex: idxB, planeIndex: cd.planeB.planeIndex },
        });
      }

      if (this.connections.length > 0) {
        const maxId = Math.max(...this.connections.map((c) => c.id));
        this.connIdCounter = Math.max(maxId + 1, this.connIdCounter);
      }
    } else {
      // ---------- 新格式（简化命名） ----------
      this.connIdCounter = data.n || 1;
      const thickness = data.t;
      const idToIdx = new Map();

      // 1. 重建机构
      for (const md of data.m || []) {
        const mech = Mechanism.fromSimplifiedJSON(md, thickness);
        idToIdx.set(mech.id, this.mechanisms.length);
        this.mechanisms.push(mech);
        this.sceneManager.addObject(mech.group);
      }

      // 2. 重建连接（mechanismId = 0 表示基准平面 → mechanismIndex = -1）
      for (const cd of data.c || []) {
        const [mA, pA] = cd.a;
        const [mB, pB] = cd.b;
        const idxA = mA === 0 ? -1 : idToIdx.get(mA);
        const idxB = mB === 0 ? -1 : idToIdx.get(mB);
        if (idxA === undefined || idxB === undefined) {
          console.warn("连接缺少机构，跳过", cd);
          continue;
        }
        this.connections.push({
          id: cd.i,
          planeA: { mechanismIndex: idxA, planeIndex: pA },
          planeB: { mechanismIndex: idxB, planeIndex: pB },
        });
      }

      if (this.connections.length > 0) {
        const maxId = Math.max(...this.connections.map((c) => c.id));
        this.connIdCounter = Math.max(maxId + 1, this.connIdCounter);
      }
    }

    this._rebuildAdjList();
    this._chainCache.clear();
    this._topoVersion++;

    // 恢复激活机构：优先按撤销前的机构 id 找回，找不到则回退到第一个
    let restoredActive = 0;
    if (prevActiveId !== null) {
      const i = this.mechanisms.findIndex((m) => m.id === prevActiveId);
      restoredActive = i !== -1 ? i : 0;
    }
    if (this.mechanisms.length > 0) {
      this.activeIdx = restoredActive;
      this._topoHighlightId = this.mechanisms[restoredActive].id;
    } else {
      this.activeIdx = -1;
      this._topoHighlightId = null;
    }

    // 恢复撤销前选中的平面（重建后网格引用已失效，需重新解析）
    this.selectedPlaneData = null;
    if (prevSel) {
      if (prevSel.isBase) {
        const base = this.sceneManager.refPlane;
        if (base) {
          this.selectedPlaneData = {
            mesh: base,
            planeIndex: prevSel.planeIndex ?? 1,
            mechanismIndex: -1,
            isBasePlane: true,
          };
          this.activeIdx = -1;
          this._topoHighlightId = null;
        }
      } else if (prevSel.mechId !== null) {
        const mi = this.mechanisms.findIndex((m) => m.id === prevSel.mechId);
        if (mi !== -1) {
          const plane = this.mechanisms[mi].group.userData.allPlanes.find(
            (p) => p.planeIndex === prevSel.planeIndex
          );
          if (plane) {
            this.selectedPlaneData = {
              mesh: plane.mesh,
              planeName: plane.planeName,
              planeIndex: plane.planeIndex,
              mechanismIndex: mi,
              mechanismGroup: plane.mechanismGroup,
              lPartGroup: plane.lPartGroup,
            };
          }
        }
      }
    }

    if (!exact) {
      this.applyConstraints();
    }
    this.updateAllFrames();
    this._markDirty();
    if (!exact) this._renumberConnections(); // 可选：导入后立即重排
  }

  _saveState() {
    this.history.push(this.serialize());
  }

  /**
   * 动画（或直接应用）完成后的状态提交。
   * 若动画启动后发生过撤销/重做/导入（epoch 变化），则跳过提交，
   * 避免把过期状态压入历史栈而截断 redo 分支。
   */
  _commitPostAnimation() {
    const ce = this.animState.completedEpoch;
    if (ce !== null && ce !== undefined && ce !== this._epoch) return;
    this._saveState();
  }

  undo() {
    const state = this.history.undo();
    if (state) {
      this.restore(state, { exact: true });
      return true;
    }
    return false;
  }

  redo() {
    const state = this.history.redo();
    if (state) {
      this.restore(state, { exact: true });
      return true;
    }
    return false;
  }

  // ----- 清理（不变）-----
  destroy() {
    if (this._disposed) return;
    this._disposed = true;

    for (const m of this.mechanisms) {
      this.sceneManager.removeObject(m.group);
      m.dispose();
    }
    this.mechanisms = [];
    this.connections = [];
    this._adjList.clear();
    this._chainCache.clear();
    this.history.clear();

    this._boundListeners.forEach(({ target, event, handler }) => {
      target.removeEventListener(event, handler);
    });
    this._boundListeners = [];

    if (this.animState.active) {
      this.animState.active = false;
      this.animState.onComplete = null;
    }
    this.onUpdate = null;
  }

  renumber() {
    if (this.mechanisms.length === 0) return false;

    // 先恢复高亮/选中材质，再清空记录。
    // 注意：不能只清空数组——高亮网格的材质若不被恢复，将永远无法去除。
    this.clearConnectionSelection();
    this.clearConnectionChainHighlight();
    this.clearHighlights();

    // 清空选择/高亮状态
    this.activeIdx = -1;
    this.selectedPlaneData = null;
    this.highlightedFrameIndices.clear();
    this.highlightedConnectionIds.clear();
    this._topoHighlightId = null;

    // 执行重排序（原地修改）
    renumberBySizeThenGraph(this.mechanisms, this.connections);

    // 重建数据结构
    this._rebuildAdjList();
    this._chainCache.clear();
    this._topoVersion++;
    this._renumberConnections();

    // 更新场景中所有 group 的引用顺序不影响渲染
    this._markDirty();
    this._saveState();
    return true;
  }

  clearAll(recordHistory = true) {
    this.contactModel = undefined;
    this.motionModel = undefined;
    for (const m of this.mechanisms) {
      this.sceneManager.removeObject(m.group);
      m.dispose();
    }
    this.mechanisms = [];
    this.connections = [];
    this._adjList.clear();
    this._chainCache.clear();
    this.connIdCounter = 1;
    this._topoVersion++;
    this.activeIdx = -1;
    this.selectedPlaneData = null;
    this.highlightedFrameIndices.clear();
    this.highlightedConnectionIds.clear();
    this.chainHighlightedPlanesL1 = [];
    this.chainHighlightedPlanesL2 = [];
    this.selectedConnA = null;
    this.selectedConnB = null;
    this._markDirty();
    if (recordHistory) this._saveState();
  }
}
