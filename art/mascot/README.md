# 电警喵 3D 角色

在带 Canvas 2D 和 Path2D 的浏览器里使用 Three.js。角色沿 +Y 直立，正脸朝 +Z，地面位于 y=0。头发和发饰相对最初的 66/34 版整体下移 13.5 mm。静止正交正面视图中，发顶高约 1.87324，外眼角高约 1.69710，下巴高约 1.59950。以外眼角为界，上下比例为 64.3% 和 35.7%，不计猫耳、耳机与发饰。节点后缀 L、R 以正面观察者的左右为准。模型从代码独立生成，构建和运行都不需要参考模型、外部贴图或网络。

```js
import * as THREE from 'three';
import { createMascot } from './mascot/mascot.mjs';
import { controller } from './mascot/pose.mjs';

const miao = createMascot(THREE);
scene.add(miao);
miao.getObjectByName('Headphones').visible = false;
const animate = controller(miao);
// 每帧在渲染前调用，参数依次是秒数、水平和垂直指针位置、偏航角偏移
animate(2.42, 0, 0, 0);
```

- `mascot.mjs` 构造发束、服饰与配件。HairAssembly 统一定位头发、猫耳、蝴蝶结和耳机，后发绑定时烘入 Body，发根与发尾关节跟随偏移。耳机、星形发夹和头带可以整组隐藏。白衬衫的左右翻领分别放样，双道黑色饰边贴着领面转过领尖并延伸至后领。
- `face.mjs` 用横截面定义颌骨和鼻梁。眼窝围绕独立的角膜曲面下凹，眼白固定在眼眶内，虹膜和两处高光沿角膜分层移动，眼睑遮盖各层完成眨眼。左右虹膜共用同一张矢量绘制的纹理。
- `rig.mjs` 为身体、裙子和后发生成共享蒙皮。Hips、Spine、Chest、Neck、Head 为主链，肩、臂、腕与双腿分侧控制。HairBase、HairEnds、Skirt 控制次级摆动。手掌整体运动，没有逐指绑定、足部逆向运动学或布料碰撞。
- `pose.mjs` 在 8 秒内循环。指针输入范围为 −1 到 1，向右、向上为正。形变 Blink、Lift、Smile 的范围为 0 到 1，Look 的范围为 −1 到 1。同一表情会驱动多个网格，单独设置表情时需遍历所有含对应名称的 morphTargetDictionary。
- 上一级的 `idle.mjs` 采样同一套动作到 GLB，眨眼处加密关键帧。重放 GLB 时直接使用 AnimationMixer，不要同时运行 controller。GLB 中的 Headphones 可按名称隐藏，Idle 为唯一动画。

使用标准材质时请提供环境光及方向光。启动器的卡通光照由上一级的 `finish.mjs` 实现。皮肤着色器在阴影处增加自发光补光，亮面只保留微弱的暖色。释放资源时须遍历模型，对几何体、材质、纹理和骨架分别去重并调用 dispose。
