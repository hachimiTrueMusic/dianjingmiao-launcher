import {build} from 'esbuild';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const dest=resolve(process.env.DJM_OUTPUT||'../../studio3d');
const data=await readFile(resolve(dest,'DJM.glb'));
const {outputFiles}=await build({entryPoints:['orbit.mjs'],bundle:true,write:false,minify:true});
const license=await readFile('node_modules/three/LICENSE','utf8');
await writeFile(resolve(dest,'DJM.html'),`<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>电警喵 · 3D</title>
<style>
body {margin:0;overflow:hidden;background:radial-gradient(ellipse at 52% 50%,#fff,#f6f1fd 52%,#c3c7e3);color:#231b38;font:14px "Microsoft YaHei",sans-serif}
canvas{display:block;cursor:grab;touch-action:none}canvas:active{cursor:grabbing}
header,footer{position:fixed;left:4%;pointer-events:none}header{top:6%}footer{bottom:6%;color:#5f5277}
b{font:italic 900 15px Arial;letter-spacing:2px;color:#d0006b}h1{font-size:36px;margin:6px 0}
nav{position:fixed;right:4%;top:6%;display:grid;gap:9px}
button{cursor:pointer;background:white;color:inherit;font:600 14px "Microsoft YaHei";border:1px solid #b3adce;padding:9px 18px;border-radius:22px;box-shadow:0 3px 0 #ada7bb}
button:hover,button.on{color:white;background:#d90072}
section{position:fixed;right:4%;bottom:6%;display:grid;grid-template-columns:1fr auto;align-items:center;gap:7px;color:#534767;font-size:13px}
section input,section button{grid-column:span 2;accent-color:#d90072}output{font-variant-numeric:tabular-nums}
@media(min-width:651px) and (max-height:700px){nav{top:3%;gap:5px;max-height:70vh;overflow:auto;padding:4px}button{padding:6px 14px}section{bottom:3%}}
@media(max-width:650px){section{display:none}}
@media(max-width:650px){nav{top:auto;bottom:2%;grid-template-columns:repeat(3,1fr);left:4%;gap:5px}button{padding:6px}header{top:1%}h1{font-size:18px}footer{display:none}}
</style><header><b>DJM / 05</b><h1>电警喵</h1>发型定稿 · 64.3% / 35.7%</header>
<nav><button id="near">面部特写</button><button id="side">侧脸</button><button id="crown">俯看发顶</button><button id="hands">双手特写</button><button id="turn">转到背面</button><button id="phones" class="on">耳机</button><button id="play">待机动作</button><button id="style" class="on">分色描边</button><button id="reset">全身视角</button></nav>
<section><label for="time">待机动作</label> <output id="stamp">0.00 s</output>
<input type="range" id="time" aria-label="待机动作时间" min="0" max="8" step="0.01" value="0">
<button id="blink">查看眨眼</button></section>
<footer>拖动旋转　·　滚轮缩放　·　右键平移</footer>
<script id="model" type="application/octet-stream">${data.toString('base64')}</script>
<script>/*! ${license} */\n${outputFiles[0].text.replaceAll('</script','<\\/script')}</script></html>`);
