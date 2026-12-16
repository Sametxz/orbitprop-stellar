// GLSL for the planet and its moons. Everything is computed: there are no textures to load.

const NOISE = `precision highp float;
float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<5;i++){s+=a*n(p);p=mat2(1.6,1.2,-1.2,1.6)*p+7.3;a*=.5;}return s;}`;
/* the planet's clouds. mode 0: the hero globe; 1: a close view at dusk; 2: faint belts inside the reserve; 3: the sun behind it */
export const F_CLOUD =
  NOISE +
  `
uniform vec2 r,rot;uniform float T,dpr,mode,cap;uniform vec3 P;
const vec3 NIGHT=vec3(.0862745,.1568627,.1764706),INK=vec3(.0431373,.0823529,.0901961);
vec3 belt(float y){vec3 cream=vec3(.860,.800,.705),rust=vec3(.470,.205,.150),tan_=vec3(.800,.585,.430),ochre=vec3(.700,.410,.275),pole=vec3(.470,.555,.560);
 vec3 k=cream;
 k=mix(k,rust,smoothstep(.10,.135,y)*(1.-smoothstep(.275,.31,y)));
 k=mix(k,ochre,smoothstep(.19,.21,y)*(1.-smoothstep(.235,.255,y))*.7);
 k=mix(k,tan_,smoothstep(.40,.43,y)*(1.-smoothstep(.50,.54,y)));
 k=mix(k,rust,smoothstep(.58,.60,y)*(1.-smoothstep(.635,.66,y))*.8);
 k=mix(k,ochre,smoothstep(-.17,-.135,y)*(1.-smoothstep(-.095,-.07,y))*.55);
 k=mix(k,rust,(1.-smoothstep(-.255,-.22,y))*smoothstep(-.43,-.39,y));
 k=mix(k,tan_,(1.-smoothstep(-.56,-.53,y))*smoothstep(-.70,-.66,y));
 k=mix(k,pole*.9,smoothstep(.72,1.0,y));k=mix(k,pole*.8,1.-smoothstep(-1.02,-.74,y));return k;}
const vec2 STORM=vec2(-.16,-.335);
vec3 layer(float lon,float lat,float age,float seed){
 vec2 sv=(vec2(lon,lat)-STORM)/vec2(.185,.088);float sl=length(sv);
 float L=lon+.0065*sin(lat*13.+.6)*age*smoothstep(.9,1.9,sl);
 vec2 q=vec2(L*4.2+seed,lat*11.);vec2 c1=vec2(fbm(q*1.3+3.),fbm(q*1.3+11.))-.48;
 float w=fbm(q+c1*2.6),w3=fbm(q*2.7+c1*3.4+w*1.6);
 float fine=fbm(vec2(L*9.+seed,lat*62.)+c1*5.+w3*1.4);
 float push=.055*exp(-pow((sl-1.25)*1.5,2.))*clamp(sv.y*2.2,-1.,1.);
 vec3 k=belt(lat-push+(w-.47)*.135+(w3-.47)*.075+(fine-.5)*.02);
 k*=(.80+.40*fine)*(.86+.28*w3);k=mix(k,k*vec3(1.04,.90,.78),smoothstep(.45,.75,w)*.55);
 float sa=atan(sv.y,sv.x)+sl*4.6-age*.012;float sw=fbm(vec2(sl*5.2+seed*.1,0.)+vec2(cos(sa),sin(sa))*1.15+c1*2.2);
 vec3 st=mix(vec3(.70,.30,.17),vec3(.86,.60,.42),smoothstep(.30,.74,sw)*.78)*(.82+.3*fine);
 float rim=smoothstep(1.14,.94,sl+(w3-.5)*.42);
 k=mix(k,vec3(.93,.87,.77)*(.85+.25*fine),smoothstep(1.34,1.10,sl+(w3-.5)*.75+(fine-.5)*.4)*.5);
 return mix(k,st,rim);}
/* two layers, each 20 to 80 s old, crossfaded so a layer has no weight when its age wraps */
vec3 clouds(float lon,float lat){float f1=fract(T/60.),f2=fract(T/60.+.5);float w1=smoothstep(0.,1.,1.-abs(2.*f1-1.));
 return mix(layer(lon,lat,20.+60.*f2,61.+17.*mod(floor(T/60.+.5),7.)),layer(lon,lat,20.+60.*f1,3.+17.*mod(floor(T/60.),7.)),w1);}
void main(){
 /* the hero is drawn with y up; stills are drawn top row first, ready to copy out */
 vec2 p=vec2(gl_FragCoord.x,mode<.5?r.y-gl_FragCoord.y:gl_FragCoord.y)/dpr;float W=r.x/dpr,H=r.y/dpr,l=0.,lon,lat;vec2 d=vec2(0.);
 if(mode>.5&&mode<1.5){lat=.34-(p.y/H)*1.02;lon=(p.x-W*.5)/760.-.93;}
 else{d=(p-P.xy)/P.z;d.y=-d.y;l=length(d);if(l>1.01){gl_FragColor=vec4(mode<.5?vec3(0.):NIGHT,1.);return;}
  vec2 e=mat2(rot.x,-rot.y,rot.y,rot.x)*d;lon=atan(e.x,max(sqrt(max(0.,1.-dot(e,e))),.001));lat=asin(clamp(e.y,-1.,1.));}
 vec3 k=clouds(lon,lat),c=k;
 if(mode>.5&&mode<1.5){float x=p.x/W,li=mix(.12,.30,smoothstep(0.,.50,x));li=mix(li,cap,smoothstep(.79,1.04,x));
  c=k*li*mix(vec3(.80,.95,1.05),vec3(1.),smoothstep(.2,.9,x));c=mix(c,NIGHT,(1.-smoothstep(0.,.42,x))*.65);c=mix(c,NIGHT,smoothstep(H*.70,H*.97,p.y));}
 else if(mode>1.5&&mode<2.5){float q=dot(k,vec3(.3,.5,.2))-.55;c=NIGHT*(1.+q*.42*smoothstep(0.,60.,p.y)*(1.-smoothstep(H-220.,H-20.,p.y)));}
 else if(mode>2.5){float li=max(0.,dot(vec3(d,sqrt(max(0.,1.-l*l))),normalize(vec3(.50,.66,-1.25))));
  c=mix(INK+min(k*pow(li,.48)*1.75,vec3(.97,.93,.86)),NIGHT,smoothstep(1.-2.4/P.z/dpr,1.,l));}
 gl_FragColor=vec4(c,1.);}`;
/* one surface for every moon: plains, then craters in five sizes, each a bowl with a raised rim */
const GROUND =
  NOISE +
  `uniform float id;
vec2 h2(vec2 p){return vec2(h(p),h(p+37.7));}
float pits(vec2 m,float keep,float f,float lo){float s=0.,a=.118/f;for(int o=0;o<5;o++){if(float(o)>=lo)break;vec2 g=m*f+float(o)*9.3+id*3.1,i=floor(g);
 for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec2 c=i+vec2(x,y),q=h2(c+.5);if(h(c+7.1)>keep)continue;float R=.12+.32*pow(h(c+3.3),2.4),d=length(g-c-.5-(q-.5)*.5)/R;if(d>2.)continue;
  s+=a*R*2.6*((d<1.?(d*d-1.)*(1.-.35*smoothstep(.45,.0,d)):0.)+.42*exp(-pow((d-1.)/.20,2.))+.10*smoothstep(2.,1.,d));}f*=2.15;a*=.48;keep*=.86;}return s;}
float plain(vec2 m){return smoothstep(.50,.64,fbm(m*1.35+17.4+id*5.3));}
float height(vec2 m,float f,float lo){float d=plain(m);return pits(m,.56,f,lo)*(1.-.66*d)+(fbm(m*9.+3.+id)-.5)*.034*(1.-.7*d)-.02*d;}
vec2 wrap(vec2 e){float q=length(e);return q<.001?e:e*asin(min(q,.9995))/q;}`;
export const F_MOON =
  GROUND +
  `uniform vec3 v,c0,c1;uniform float flip;
void main(){vec2 e=(gl_FragCoord.xy-v.xy)/v.z;e.y*=flip;float q=length(e),w=.75/v.z,al=1.-smoothstep(1.-w,1.+w,q);if(q>.9995){e*=.9995/q;q=.9995;}
 vec2 m=wrap(e);float z=sqrt(1.-q*q),p=1.3/v.z,f=1.5,lo=clamp(log2(v.z/9.),1.,5.),H=height(m,f,lo),d=plain(m);vec2 g=vec2(height(m+vec2(p,0.),f,lo)-H,height(m+vec2(0.,p),f,lo)-H)/p;
 vec3 c=mix(c1,c0,d*.85)*(.82+.36*fbm(m*5.+2.+id))*(1.+clamp(H*2.2,-.2,.22));
 float li=max(0.,dot(normalize(vec3(e,z)+vec3(clamp(-g*.85,-1.7,1.7)*mix(.45,1.,z),0.)),normalize(vec3(-.60,.42,.62))))*smoothstep(-.06,.14,dot(vec3(e,z),normalize(vec3(-.60,.42,.62))));
 gl_FragColor=vec4(c*(.03+1.16*pow(li,.82)),al);}`;
/* the hero: cloud texture and sunlight. Moons and their shadows are elements above it */
export const F_SKY = `precision highp float;uniform sampler2D tex;uniform vec2 r;uniform vec3 P,ground;uniform float dpr,fall;
void main(){vec2 p=vec2(gl_FragCoord.x,r.y-gl_FragCoord.y)/dpr;vec2 d=(p-P.xy)/P.z;float l=length(d),aa=1.2/P.z/dpr;vec3 k=texture2D(tex,gl_FragCoord.xy/r).rgb,col=ground;
 if(l<1.+aa){vec3 nn=vec3(d.x,-d.y,sqrt(max(0.,1.-l*l)));float li=clamp(dot(nn,normalize(vec3(-.60,.42,.62))),0.,1.);k*=.05+1.06*pow(li,fall);k=mix(k,k*vec3(.80,.88,.96),1.-smoothstep(0.,.5,li));col=mix(k,ground,smoothstep(1.-2.*aa,1.,l));}
 gl_FragColor=vec4(col,1.);}`;
/* the access moon. Its surface is baked once (R tone, GB relief) and then only relit */
export const F_BAKE =
  GROUND +
  `uniform vec2 r;
void main(){vec2 e=(gl_FragCoord.xy-.5*r)/(.5*r.x-1.);float q=length(e);if(q>.9995){e*=.9995/q;q=.9995;}
 vec2 m=wrap(e);float z=sqrt(1.-q*q),w=1.6/r.x,H=height(m,1.9,5.),d=plain(m);vec2 g=vec2(height(m+vec2(w,0.),1.9,5.)-H,height(m+vec2(0.,w),1.9,5.)-H)/w;
 float c=mix(.92,.46,d)*(.80+.40*fbm(m*5.+2.))*(.90+.20*fbm(m*31.))*(1.+clamp(H*2.6,-.22,.26));
 gl_FragColor=vec4(c/1.5,clamp(-g*.82,-1.9,1.9)*mix(.45,1.,z)*.25+.5,1.);}`;
export const F_LIT = `precision highp float;uniform sampler2D tex;uniform vec2 r;uniform vec3 L;uniform float k;
void main(){vec2 e=(gl_FragCoord.xy-.5*r)/(.5*r.x-1.);e.y=-e.y;float q=length(e),w=1.5/r.x;vec3 s=texture2D(tex,.5+e*k).rgb,nn=vec3(e,sqrt(max(0.,1.-q*q)));
 float li=max(0.,dot(normalize(nn+vec3((s.gb-.5)*4.,0.)),L))*smoothstep(-.10,.16,dot(nn,L));li=pow(min(li,1.),.62);
 gl_FragColor=vec4(vec3(.0431373,.0823529,.0901961)*(1.-li)+s.r*1.5*vec3(.968,.893,.776)*li,1.-smoothstep(1.-w,1.+w,q));}`;
