import * as T from 'three';

export function bubbles(group,sky){
  const bubble = new T.ShaderMaterial({
    transparent:true,depthWrite:false,
    uniforms:{sky:{value:sky},cursor:{value:new T.Vector2()},time:{value:0}},
    vertexShader:`
      varying vec3 N;
      varying vec2 sceneUv;
      void main(){
        N=normal;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
        sceneUv=.5+.5*gl_Position.xy;
      }`,
    fragmentShader:`
      varying vec3 N;
      varying vec2 sceneUv;
      uniform vec2 cursor;
      uniform float time;
      uniform sampler2D sky;
      void main(){
        vec3 n=normalize(N);
        float z=abs(n.z);
        float rim=pow(1.-z,1.4);
        vec3 c=.57+.43*cos(vec3(0.,2.,4.)+15.*z+5.*n.y+n.x*3.+.45*sin(time));
        vec3 refraction=texture2D(sky,sceneUv-.07*n.xy*(1.-z)).rgb;
        c=mix(pow(refraction,vec3(.45)),c,.39+rim*.41);
        vec3 h=normalize(vec3(-.48,.68,.55)+.1*vec3(cursor,0.));
        float shine=pow(max(0.,dot(n,h)),95.)+pow(max(0.,dot(n,-h*vec3(1.,1.,-1.))),46.);
        shine+=smoothstep(.42,.94,n.y)*exp(-135.*pow(abs(z-.54+.12*n.x),2.));
        shine+=.73*exp(-220.*pow(abs(z-.28),2.))*max(0.,-n.y);
        gl_FragColor=vec4(c+.7*rim+shine,.135+rim*.9+shine);
      }`
  });
  const sphere=new T.SphereGeometry(1,48,32);
  const points=[[644,246,60],[711,210,15],[1232,165,63],[575,373,23],[493,129,16],
    [1242,409,34],[1128,530,13],[624,594,73],[171,379,43],[433,332,8],[372,98,12],[673,477,12]];
  const items=points.map(([x,y,r],i)=>{
    const m=new T.Mesh(sphere,bubble);
    m.position.set(x-640,360-y,i%4===0?420:-430);
    m.scale.setScalar(r);
    group.add(m);
    return m;
  });
  return (t,x,y)=>items.forEach((m,i)=>{
    m.position.y=360-points[i][1]+12*Math.sin(t*.63+i*1.5)+y*9;
    m.position.x=points[i][0]-640+7*Math.sin(t*.32+i)+x*11;
  });
}
