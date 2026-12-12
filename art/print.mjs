// Screen-printed layers, in 1280 × 720 design coordinates. No external textures.
const tau = 2 * Math.PI;
export function printLayer(draw, scale = 2) {
  const canvas = document.createElement('canvas');
  canvas.width = 1280 * scale;
  canvas.height = 720 * scale;
  const c = canvas.getContext('2d');
  c.scale(scale,scale);
  draw(c);
  return canvas;
}

function gradient(c, coords, stops) {
  const g = c.createLinearGradient(...coords);
  for (const [p,col] of stops) g.addColorStop(p,col);
  return g;
}

function dot(c,x,y,r,color) {
  c.beginPath();
  c.arc(x,y,r,0,tau);
  c.fillStyle=color;
  c.fill();
}

function flare(c,x,y,r,color) {
  const g = c.createRadialGradient(x,y,0,x,y,r);
  g.addColorStop(0, color);
  g.addColorStop(1, 'transparent');
  dot(c,x,y,r,g);
}

function sparkle(c,x,y,r,col='white') {
  c.save();
  c.translate(x,y); c.scale(r,r);
  c.fillStyle = col;
  c.fill(new Path2D('M0 -1 Q.035 -.06 .8 0 Q.035 .06 0 1 Q-.035 .06 -.8 0 Q-.035 -.06 0 -1'));
  c.restore();
}

export function pop(c) {
  const ink='#261839', pink='#f60081';
  c.fillStyle=gradient(c,[308,80,830,620],[[0,'#ff79c3'],[.43,'#ffe5f4'],[.64,'#ffb6e5'],[1,'#fb2da2']]);
  c.fillRect(0,0,1280,720);
  c.save();
  c.translate(874,354);
  for(let k=0;k<64;k++) {
    c.rotate(tau/64);
    c.fillStyle = k%3 ? '#ffffff3d' : '#ff72ca40';
    c.beginPath(); c.moveTo(0,0);c.lineTo(1100,-12);c.lineTo(1100,k%2?23:55);c.fill();
  }
  c.restore();
  for (let j=0;j<75;j++) for(let i=0;i<131;i++) {
    const x=i*10+j%2*5, y=j*10;
    const d=Math.max(0,1-Math.hypot(x-70,y-55)/475,1-Math.hypot(x-1130,y-654)/390);
    dot(c,x,y,.55+3.7*d, d>.7?'#fff7f9':'#fffd');
  }
  function checker(x,y,n,size,angle) {
    c.save(); c.translate(x,y);c.rotate(angle);c.transform(1,0,-.4,1,0,0);
    c.fillStyle='white';c.fillRect(0,-2,n*size,2*size+4);
    c.fillStyle=ink;
    for(let i=0;i<n;i++) c.fillRect(i*size,(i%2)*size,size,size);
    c.restore();
  }
  function band(x,y,a,w,h,col) {
    c.save();c.translate(x,y);c.rotate(a);c.fillStyle=col;c.fillRect(0,0,w,h);c.restore();
  }
  for (const [x,y,a,w] of [[-40,650,-.76,920],[966,680,-.8,700],[868,409,-.44,660]]) {
    band(x,y,a,w,25,'white');
    band(x+25,y+19,a,w,6,'white');
    band(x+42,y+29,a,w,11,pink);
    band(x+59,y+30,a,w,2,ink);
  }
  checker(-50,97,21,17,-.22);checker(1020,180,24,18,-.42);
  checker(188,666,39,13,-.23);
  for(const [radius,width,color] of [[362,17,'#fff'],[347,4,'#fff'],[390,2,ink],[376,1,'white']]) {
    c.beginPath(); c.arc(925,366,radius,0,tau);
    c.strokeStyle=color;c.lineWidth=width;c.stroke();
  }
  c.save();
  c.translate(910,325);c.rotate(-.36);
  for(const [ry,l] of [[148,5],[169,1.3]]) {
    c.beginPath();c.ellipse(0,0,557,ry,0,0,tau);
    c.strokeStyle='white';c.lineWidth=l;c.stroke();
  }
  c.restore();
  for (const [x,y,r] of [[382,256,28],[342,274,13],[40,262,25],[1152,120,47],[1219,87,11],[630,506,23],[533,294,24],[46,568,43]]) {
    sparkle(c,x,y,r); sparkle(c,x+22,y-20,6,ink);
  }
  c.save();c.translate(1266,217);c.rotate(Math.PI/2);
  c.fillStyle=ink; c.font='900 italic 11px Arial';c.letterSpacing='1px';
  c.fillText('DJM®   /   HYPER POP    +    STEREO',0,0);
  for(let i=0;i<35;i++) c.fillRect(223+i*3,-10,1+i%3*.67,10);
  c.restore();
}

// Small deterministic generator keeps every tuft and reflection stable on resize.
function seedRand(n) {
  return () => ((n=Math.imul(n,1664525)+1013904223>>>0)/4294967296);
}
export function coast(c) {
  const rand=seedRand(23);
  c.fillStyle=gradient(c,[0,0,0,720],[[0,'#004ed1'],[.23,'#008ded'],[.46,'#40c9ff'],[.64,'#d3fffc'],[.67,'#fff'],[.671,'#159eda'],[.84,'#00d8df'],[1,'#1c9ae0']]);
  c.fillRect(0,0,1280,720);
  c.globalCompositeOperation='screen';
  flare(c,597,143,278,'#a9faff');
  flare(c,597,143,88,'#fff');
  flare(c,597,143,41,'white');
  sparkle(c,597,143,67);
  for(let i=0;i<55;i++){
    c.save();c.translate(597,143);c.rotate(rand()*tau);
    c.fillStyle=gradient(c,[0,0,200,0],[[0,'#fff9'],[1,'#fff0']]);
    c.beginPath();c.moveTo(0,0);c.lineTo(200+rand()*110,-rand()*11);c.lineTo(240,0);c.fill();c.restore();
  }
  c.globalCompositeOperation='source-over';
  for(let i=0;i<7;i++) {
    c.lineWidth=i===1?2:1;
    c.beginPath();c.moveTo(-50,360+i*5);
    c.bezierCurveTo(390,590-i*19,600,-110+i*19,1330,87+i*4);
    c.strokeStyle=['#fff9','#fffa','#fffb','#fff9','#fff4','#fff3','#fff2'][i];c.stroke();
  }
  c.fillStyle=gradient(c,[200,490,680,50],[[0,'#fff0'],[.65,'#ffffff57'],[1,'#fff0']]);
  c.fill(new Path2D('M-50 360 C390 590 600 -110 1330 87 C600 4 390 476 -50 390 Z'));
  // Layered cumulus banks
  for (let i=0;i<28;i++) {
    const x=rand()*1450-75, w=40+rand()*155, y=471-rand()*55;
    const h=(1-Math.exp(-Math.pow((x-300)/225,2))*.6)*w*.59;
    for (let j=0;j<100;j++){
      const t=rand()*2-1, s=rand()*.2+.05;
      const yy=y-h*(1-t*t)*(.32+rand()*.61)+j*.13;
      const r=w*s;
      c.fillStyle=gradient(c,[0,yy-r,0,yy+r],[[0,'#fff'],[.48,'#ebfaff'],[1,'#c2e8ffbb']]);
      c.beginPath();c.ellipse(x+t*w,yy,r,r*.79,0,0,tau);c.fill();
    }
  }
  c.fillStyle=gradient(c,[0,433,0,484],[[0,'#d9ffff00'],[1,'#edffff']]);c.fillRect(0,433,1280,51);
  c.fillStyle=gradient(c,[0,484,0,720],[[0,'#089cda'],[.4,'#00d8df'],[1,'#1c9ae0']]);c.fillRect(0,484,1280,236);
  for(let i=0;i<7800;i++){
    const x=rand()*1280, t=rand(),y=484+240*t*t;
    c.fillStyle=rand()<.36?'#0084d434':'#f2ffff77';
    c.fillRect(x,y,(rand()*25+2)*(.3+t),.3+rand()*t*1.5);
    if(Math.abs(x-596)<(rand()*74+98*t)) c.fillRect(x,y,2+rand()*16,1.8);
  }
  for(let i=0;i<55;i++) sparkle(c,500+rand()*168,484+rand()*170,3+rand()*10);
  for(const [x,y,s] of [[626,507,37],[553,528,16],[104,506,22],[1256,515,28]]) {
    c.save();c.translate(x,y);c.scale(s,s);
    c.fillStyle='#0175ab';c.fill(new Path2D('M-.48 0H.47L.31 .1H-.39Z'));
    c.fillStyle='white';c.fill(new Path2D('M-.04 -1L-.4 -.08H-.04Z M.02 -.91Q.25 -.74 .36 -.08H.02Z'));
    c.restore();
  }
  for (const flip of [false,true]) {
    c.save();if(flip){c.translate(1280,83);c.scale(-.8,.9)}
    const ground=x=>565+Math.sin(x*.004-1)*65+x*.24;
    c.beginPath();c.moveTo(0,740);
    for(let x=0;x<720;x++)c.lineTo(x,ground(x));
    c.lineTo(720,740);c.fillStyle=gradient(c,[0,520,0,720],[[0,'#c1ec10'],[.55,'#73c504'],[1,'#309500']]);c.fill();
    for(let i=0;i<15000;i++){
      const x=rand()*690,y=ground(x)+rand()*230;
      const h=rand()*(y-480)*.18+2;
      c.fillStyle=['#4e9c0055','#edff4488','#7dd829','#ffe','white'][rand()<.99?Math.floor(rand()*3):3];
      c.beginPath();c.moveTo(x,y);c.lineTo(x+h*.34,y-h);c.lineTo(x+h*.15,y);c.fill();
    }
    for(let i=0;i<67;i++){
      const x=rand()*642,y=ground(x)+rand()*174,r=2+rand()**4*18;
      c.save();c.translate(x,y);c.rotate(rand());c.scale(1,.59+rand()*.43);
      c.fillStyle='white';for(let j=0;j<11;j++){c.rotate(tau/11);c.beginPath();c.ellipse(r*.55,0,r*.51,r*.15,0,0,tau);c.fill();}
      dot(c,0,0,r*.28,'#ffb900');c.restore();
    }
    c.restore();
  }
}
