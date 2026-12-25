# F-FRRS · Multiscale motion

[中文说明](README.zh-CN.md) · [Original editor manual](README.legacy.md) · [MIT license](LICENSE)

The [paper1](paper1/) viewer accompanies *Multiscale configuration representation and motion reachability in fractal reconfigurable robots*. It computes joint motion from initial configurations, checks docking sites and displays the resulting connection matrices. Each case contains a fixed sequence or a single configuration. The [original editor](index.html) remains separate.

## Run locally

Download and extract this repository or clone it. In the repository root, start a local HTTP server with Python 3.

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Open <http://127.0.0.1:8000/paper1/> in a browser with WebGL 2. The viewer uses the bundled Three.js files. Opening the HTML file directly prevents module and scene loading. Stop the server with Ctrl+C.

Start with Fig. 13(c). Click **Next step** twice and orbit the gripper. Select another case or enter a step and press **Go**. A jump evaluates all intervening operations. Moving backwards starts again at step 0. Use **Fit** after a long motion. The language button switches between English and Chinese.

## Figure poses

Choose **Figure poses** for 90 static views from the article and supplements. The first number identifies the figure. The second counts distinct simulator views in display order within that group, skipping photographs, diagrams and repeated views. The right panel lists highlighted module IDs. **Show all modules** restores parts hidden in a detail view. The tables always refer to the full configuration. The purple cube in Fig. 19 only marks the object location. These snapshots include intermediate joint angles and do not constitute additional motion sequences.

The [fixed experimental version](https://github.com/BeckChiang/F-FRRS-public/tree/908c715e74d7ee124c941fb64a78e9605ef4fbea/paper1) contains the 18 cases below. The figure browser extends that version without changing the motion core or those inputs.

## Reproduction guide

The names below match the [scene files](paper1/scenes/). A step is one turn group, lock or release. Coordinates use the smallest module edge as one unit. Each connection lists module.face at both ends and the matched and nominal site counts. Module 0 denotes the reference plane. The torso center is the midpoint of modules 1 and 2.

| Scene | Steps | What to check |
|---|---:|---|
| A, B | 9 each | Fig. 15(a,b). Compare the two docking sites on the larger module. |
| C, G | 9, 2 | S1. Inspect the equal-scale control and bridge poses. |
| D, E, F | 0 | Fig. 4. Inspect the mixed-scale stack and compare clear gaps of 2 and 1 units. |
| Fig12 | 6 | Fig. 12(f–j). Module 2 moves from (2.5, −0.5, 0.5) at step 3 to (1.5, −0.5, 4.5) at step 6. |
| Fig12k | 2 | Fig. 12(k). Click **Test top contact** at step 2. Expected rejection `GRID_NO_AREA` leaves the state unchanged. |
| Fig13c | 2 | Four fingers open. The final configuration has 21 modules and 30 connections. |
| arm | 884 | Fig. 17. Inspect the assembly and temporary supports below. |
| pinch | 4 | Inspect the two fingertip poses separately. The object and its forces are omitted. |
| small, middle, big, fractal | 0 | Compare the four arm geometries. Check the support modules in the coordinate list. |
| travel | 181 | V1. Lateral travel ends at (−10, 20, 6) with the original heading. |
| yaw | 185 | V2. The torso turns about foot 8 and ends at (−4, 20, 6). Foot 14 slides. |

For the arm, module 10 turns early to clear the gap. At steps 555–559 module 13 locks to the plane and swings module 14 aside. Module 8 turns, then module 13 reverses its motion and releases the lock. This adds four operations to the original 880-step sequence. The reference poses from old step 555 onward move forward by four indices.

Expand **§6.1 · Numerical checks** to recompute the finite cases in [numbers.js](paper1/numbers.js). Expect 384 matrices with 36 posture pairs each, 5,184 ordered pairs with diameters 5 and 4, 486 pivot costs and 246,856 residue pairs.

## Scope and files

[experiment.js](paper1/experiment.js) applies the turns and checks face overlap and site pairing. The initial state stores modules and connections. A `turn` lists module, joint and signed angle in degrees. A `join` specifies two module and face pairs. A `release` names a connection. The [motion core](paper1/core/) checks swept motion and the reference plane. Across 18 cases the 1,293 operations yield 1,311 states including the initial states.

These checks cover the supplied kinematic examples and finite calculations. They do not establish autonomous execution, dynamic stability, actuator capacity or measured grip forces. A static configuration gives no evidence of the path to it. Supplement S2 provides further numerical details.
