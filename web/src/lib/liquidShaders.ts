// All pigment coordinates are measured in screen heights, with Y pointing up.
// An analytic velocity field with paired vortices drives a persistent dye buffer.
// The field is cheap to sample at RK2 midpoints, independently of display DPI.
export const vertex = `#version 300 es
precision highp float;
out vec2 uv;
void main(){
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  uv=p;
  gl_Position=vec4(p*2.-1.,0.,1.);
}`;

const core = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 outColor;
uniform sampler2D paper, flowMap, paint;
uniform sampler2D wake, pressure;
uniform vec2 span, origin, pixel, cell, previous;
uniform float wakeGain;
uniform vec4 pointer;
uniform float clock, stepTime, grip, age, touch, fresh;
vec2 turn(vec2 p){return vec2(-p.y,p.x);}
vec2 noise2(vec2 p){
  vec2 i=floor(p),f=fract(p);
  vec2 z=(i+f*f*(3.-2.*f)+.5)/256.;
  return texture(paper,z).rg*2.-1.;
}
const mat2 twist=mat2(1.61,1.24,-1.24,1.61);
vec2 turbulent(vec2 p) {
  vec2 n=noise2(p);
  p=twist*p+12.1; n+=.52*noise2(p);
  p=twist*p+3.18; n+=.26*noise2(p);
  p=twist*p-1.05; n+=.135*noise2(p);
  return n;
}
float gauss(float x){return exp(-x*x);}
float sat(float v){return clamp(v,0.,1.);}
float pulse(){return smoothstep(.087,.27,age)*exp(-max(0.,age-.27)*4.1);}
float front(){return .032+1.0*(1.-exp(-max(0.,age-.086)*2.1));}
vec2 at(vec2 p){return origin+p/span;}
vec2 world(){return (uv-origin)*span;}
`;

// A second, persistent velocity grid carries the momentum of the pointer.
// Advect the old wake, apply the swept contact, then project out divergence.
// All velocities are in world units per second, including on wide banners.
export const advectWake = core+`
void main(){
  vec2 p=world();
  vec2 v=texture(wake,uv).xy;
  vec2 mid=texture(wake,uv-.08*stepTime*v/span).xy;
  vec2 q=uv-.16*stepTime*mid/span;
  vec2 dx=vec2(cell.x,0.),dy=vec2(0.,cell.y);
  vec2 mean=.25*(texture(wake,q-dx).xy+texture(wake,q+dx).xy+
                 texture(wake,q-dy).xy+texture(wake,q+dy).xy);
  v=mix(texture(wake,q).xy,mean,min(.26,stepTime*6.))*exp(-stepTime*2.37);
  if(touch<0.){
    vec2 local=(p-pointer.xy)/.109;
    v+=turn(local)*2.7*exp(-dot(local,local));
  }else if(touch>0.){
    vec2 stroke=pointer.xy-previous;
    float u=sat(dot(p-previous,stroke)/max(1e-8,dot(stroke,stroke)));
    float speed=length(pointer.zw);
    float size=(.065+.033*sat(speed*.47))*touch*clamp(min(span.x,span.y)*1.32,.66,1.08);
    vec2 r=(p-mix(previous,pointer.xy,u))/size;
    // Divergence-free dipole: pigment pushed at the tip returns along
    // both flanks. Sweeping the segment avoids gaps on fast flicks.
    vec2 side=turn(r);
    vec2 force=pointer.zw-2.*side*dot(side,pointer.zw);
    float entrain=(1.-exp(-stepTime*23.))*exp(-dot(r,r));
    v+=entrain*(force*.79-v);
  }
  outColor=vec4(v*min(1.,2.05/max(.01,length(v))),0.,1.);
}`;

export const divergence = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec2 dx=texture(wake,uv+x).xy-texture(wake,uv-x).xy;
  vec2 dy=texture(wake,uv+y).xy-texture(wake,uv-y).xy;
  outColor=vec4(0.,.5*(dx.x+dy.y),.5*(dx.y-dy.x),1.);
}`;

// Square world cells. Pressure is stored divided by cell width so that
// both the Jacobi solve and projection work in grid coordinates.
export const jacobi = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec4 d=texture(pressure,uv);
  d.x=(texture(pressure,uv+x).x+texture(pressure,uv-x).x+
       texture(pressure,uv+y).x+texture(pressure,uv-y).x-d.y)*.25;
  outColor=d;
}`;

export const projectWake = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec3 l=texture(pressure,uv-x).xyz,r=texture(pressure,uv+x).xyz;
  vec3 b=texture(pressure,uv-y).xyz,t=texture(pressure,uv+y).xyz;
  vec2 v=texture(wake,uv).xy-.5*vec2(r.x-l.x,t.x-b.x);
  // Restore fine rolls lost to bilinear advection.
  vec2 grad=vec2(abs(r.z)-abs(l.z),abs(t.z)-abs(b.z));
  float curl=texture(pressure,uv).z;
  v-=turn(grad)/max(.001,length(grad))*curl*stepTime*3.1;
  v*=smoothstep(vec2(0.),cell*2.,min(uv,1.-uv));
  outColor=vec4(v,curl,1.);
}`;

export const field = core+`
vec2 eddy(vec2 q, float size, float strength) {
  float r2=dot(q,q)/(size*size);
  return turn(q)*(strength/size)/(1.+r2*r2*.72);
}
void main(){
  vec2 p=world();
  float t=clock;
  float r=length(p);
  vec2 dir=p/max(.012,r);
  vec2 side=turn(dir);
  float spin=sin(t*.97);
  vec2 n=turbulent(p*4.2+vec2(-.5,.31)*t);
  vec2 v=dir*(.158+.057*sin(1.6*t+dir.x*2.)+.06*n.x);
  v+=side*(.17+.24*spin+.17*cos(5.*r-1.7*t))*(1.-smoothstep(.31,.89,r));
  v+=.10*n;
  vec2 detail=noise2(p*14.3+t*.34+n*.55);
  v+=detail*.059+noise2(p*36.+t*.64+detail)*.035;
  // Alternating eddies stretch and fold the same pool of ink.
  for(int i=0;i<10;i++) {
    float j=float(i);
    float a=j*2.399963+.48*t+.3*sin(t*1.32+j);
    float k=.4+.54*fract(j*.61);
    vec2 q=vec2(cos(a),sin(a))*(.235+.18*k+.082*sin(j*3.23+t*1.64));
    float signV=(i%2==0)?-1.:1.;
    v+=eddy(p-q,.088+.075*k,signV*(.52+.19*cos(j+2.68*t)));
    v+=eddy(p-q*.64+vec2(.05,-.018),.06*k,-signV*.36);
  }
  vec2 stirring=texture(wake,uv).xy*wakeGain;
  float moving=smoothstep(.015,.35,length(stirring));
  v*=.72-.57*moving;
  v=mix(v,dir*(-.34-.61*r)+side*(.77+cos(t*4.+r*19.)*.13),grip*.84);
  float ridge=noise2(dir*4.2+vec2(1.8,3.1)).y;
  float push=gauss((r-front()*(1.+.19*ridge))*5.5)*exp(-age*1.44)*smoothstep(0.,.12,age);
  v+=(dir+side*ridge*.21)*(push*(1.85+ridge*.43)+pulse()*.59);
  v+=stirring*.86;
  // A comb of alternating dry and saturated brush loads.
  vec2 s=vec2(p.x*.82,p.y*1.16);
  vec2 bend=turbulent(4.7*s+vec2(.65,-.27)*t+vec2(.9,1.2)*n);
  vec2 src=turbulent(s*10.5+bend*1.7+vec2(.21,-.58)*t);
  float load=src.x*.68+bend.x*.45+n.y*.32+.36*cos(r*24.-5.*t+bend.y*3.);
  outColor=vec4(v,load,src.y);
}`;

export const transport = core+`
void main(){
  vec2 p=world();
  float r=length(p);
  vec4 field=texture(flowMap,uv);
  vec2 mid=uv-.5*stepTime*field.xy/span;
  vec2 v=texture(flowMap,mid).xy;
  vec2 q=uv-stepTime*v/span;
  vec4 d=texture(paint,q);
  // A bounded sharpening step keeps the dark threads from diffusing to grey.
  vec4 l=texture(paint,q-vec2(pixel.x,0.)), b=texture(paint,q-vec2(0.,pixel.y));
  vec4 u=texture(paint,q+vec2(0.,pixel.y)), h=texture(paint,q+vec2(pixel.x,0.));
  vec4 lo=min(min(l,h),min(b,u)),hi=max(max(l,h),max(b,u));
  vec4 mean=(l+b+u+h)*.25;
  // The pigment density keeps fine dry ridges. The dissolved colour spreads
  // between adjacent parcels and mixes faster where the pointer stirs.
  d.xy=clamp(d.xy+(d.xy-mean.xy)*min(.30,stepTime*10.5),lo.xy-.00025,hi.xy+.00025);
  vec2 n=noise2(p*144.+field.zw*1.35);
  float energy=sat(length(texture(wake,uv).xy)*wakeGain*3.);
  d.z=mix(d.z,mean.z,1.-exp(-stepTime*(6.+24.*energy)));
  // Coloured blooms enter throughout the surface. Their concentration is
  // carried by the backtrace, so a stroke can fold any colour into any other.
  vec2 pool=p*4.1+vec2(.47,-.31)*clock;
  vec2 swirl=noise2(pool*.64+vec2(-.36,.33)*clock+4.26);
  vec2 bloom=noise2(pool+swirl*.72+vec2(11.37,2.69));
  float stain=bloom.x*.59+.66*noise2(pool*2.35+swirl+bloom*.49).y+.29*field.w;
  float brush=field.z+.105*n.x;
  vec4 pigment=vec4(brush,field.w+.17*n.y,stain,0.);
  if(fresh>.5) d=pigment;
  float fill=1.-exp(-stepTime*(.87+.25*gauss(2.4*r))*(1.-.54*energy));
  d.xy=mix(d.xy,pigment.xy,fill);
  d.z=mix(d.z,stain,1.-exp(-stepTime*(1.11-.81*energy)));
  // Pull existing strands into the wake. Only the shear ridges catch gold.
  float shear=abs(texture(wake,uv).z)*wakeGain;
  d.w=max(d.w,smoothstep(.016,.205,shear));
  d.x+=stepTime*d.w*field.w*.44;
  float ring=(r-front()*(1.+.19*noise2(p/max(.01,r)*4.2+vec2(1.8,3.1)).y)-.022*field.z);
  d.x+=stepTime*exp(-age*2.6)*4.5*(gauss(ring*44.)-gauss((ring+.04)*46.));
  d.w*=exp(-stepTime*1.26);
  outColor=clamp(d,vec4(-1.5),vec4(1.5));
}`;

export const resolveInk=core+`
vec3 pigment(float d, float warm, float trace, float grit) {
  vec3 soot=vec3(.035,.029,.027);
  vec3 white=vec3(.927,.895,.819);
  vec3 amber=vec3(1.,.61,.156);
  vec3 cool=mix(soot, vec3(.26,.249,.238), smoothstep(-.38,.055,d));
  cool=mix(cool,white,smoothstep(-.007,.24,d));
  cool*=1.-.27*gauss((d-.254)*18.);
  cool+=.043*smoothstep(.39,.76,d);
  cool*=1.-.34*smoothstep(.43,.68,d+.24*trace);
  cool*=1.-.19*gauss((d-.422)*25.);
  float vermilion=smoothstep(-.47,.07,trace);
  vec3 rich=mix(vec3(.37,.147,.031),vec3(.72,.051,.009),vermilion);
  vec3 red=mix(soot,rich,smoothstep(-.265,.105,d));
  red=mix(red,amber,smoothstep(.1,.34,d));
  red=mix(red,vec3(1.,.963,.655),smoothstep(.32,.52,d));
  red=mix(red,rich*.84,smoothstep(.42,.71,d+trace*.235));
  red=mix(red,soot,.76*smoothstep(.64,.94,d));
  // Let ochre and rose carry the middle tones between vermilion and ivory.
  float blend=4.*warm*(1.-warm);
  vec3 col=mix(cool,red,warm);
  col+=blend*vec3(.116,.023,.005)*smoothstep(-.21,.18,d)*(1.-smoothstep(.31,.68,d));
  float thread=gauss((d+.072)*46.)+.44*gauss((d+.17)*72.)+.35*gauss((d-.39)*70.);
  col+=thread*mix(vec3(.37,.34,.305),vec3(1.,.642,.182),warm)
    *(.4+.55*sat(trace+.48)+.24*grit);
  col*=1.-.27*gauss((d-.025)*64.);
  return col;
}
void main(){
  vec2 p=world();
  float t=clock;
  float kick=pulse();
  float r=length(p);
  vec2 dir=p/max(.001,r);
  vec2 axis=turn(dir);
  float jitter=texture(paper,gl_FragCoord.xy/256.).b-.5;
  vec2 small=noise2(p*61.+vec2(.31,-.375)*t);
  vec2 speck=noise2(p*193.+small);
  vec2 off=(small*.00155+speck*.00066);
  vec4 d=texture(paint,uv+off/span);
  vec4 flow=texture(flowMap,uv);
  vec2 tip=uv+(off+axis*.0018)/span;
  float fibre=texture(paint,tip).x-d.x;
  float v=d.x*1.13+.397*d.y+.17*flow.z+fibre*1.15;
  float bristle=sin(30.*d.x+11.*d.y+flow.w*1.5);
  v+=.036*bristle+.024*sin(61.*d.y+flow.z*3.1);
  v+=.012*speck.x+.013*jitter;
  float wind=noise2(p*4.1+vec2(.4,.17)*t).x;
  float dye=d.z+.21*d.y+.112*sin(d.y*9.+d.x*5.7)+.063*cos(d.x*15.1-4.*d.y);
  float warm=.5+.5*dye*inversesqrt(.053+dye*dye);
  float edge=length(p*vec2(.79,1.));
  float shelf=smoothstep(.36,.87,edge);
  v+=.032-shelf*(.46-.21*d.w);
  float groove=.5+.5*cos(5.*d.y+flow.z*1.3+.46*wind);
  v-=.15*smoothstep(.30,.75,d.x)*groove;
  // The grip follows moving folds instead of drawing a vertical seam.
  float fold=abs(sin(11.*r-1.75*t+1.5*d.y+.8*wind+.52*flow.w));
  vec2 ray=dir+axis*(.028*d.y+.011*wind+.007*flow.w);
  float tendril=noise2(ray*22.+t*.16).x+.55*noise2(ray*57.+t*.22).x+.19*noise2(ray*149.+t*.23).x;
  v+=tendril*(.011+.28*kick)*smoothstep(.085,.44,r);
  v-=grip*(.042+.205*smoothstep(.06,.54,r));
  float impact=(r-front()*(1.+.19*noise2(dir*4.2+vec2(1.8,3.1)).y)+.052*d.y+.028*flow.z+.019*tendril);
  float wave=gauss(impact*32.)*exp(-age*1.75)*smoothstep(.108,.22,age);
  v+=kick*.092+wave*.24;
  vec3 col=pigment(v,warm,d.y,jitter);
  // No fixed focal light. The brightest pools travel with the pigment.
  float gilded=gauss((v-.28)*18.)+.52*gauss((v+.03)*28.);
  col+=vec3(.64,.38,.12)*gilded*(.10+sat(d.w)*.91);
  col+=vec3(.72,.37,.12)*grip*gauss(fold*9.)*gauss(r*3.1);
  // Raking light catches the ridges, leaving slivers of gold leaf.
  col+=smoothstep(.067,.38,abs(fibre))*vec3(.87,.535,.155)*(.52+warm*.34);
  col+=vec3(1.,.51,.08)*(wave*.91+grip*gauss(r*5.)*.37);
  col+=vec3(1.,.66,.28)*kick*(gauss(r*4.8)*.76+.23*gauss(fold*6.));
  col+=vec3(.94,.54,.2)*gauss((v-.02)*25.)*d.w;
  col+=vec3(.10,.058,.023)*d.w*(.71+.26*bristle);
  // Brief paper exposure on release leaves some colour in the folds.
  float printMix=smoothstep(0.,.086,age)*(1.-smoothstep(.097,.232,age));
  float teeth=.45*flow.w+.26*d.y+.12*tendril;
  float cutout=gauss(r*7.)+.31*smoothstep(.31,.68,r)+v+.1*teeth-.012;
  float inkMask=smoothstep(-.21,.19,cutout);
  vec3 impression=mix(vec3(.028,.019,.016),vec3(.955,.92,.838),inkMask);
  col=mix(col,impression,printMix*(1.-smoothstep(.32,.87,r))*.63);
  float retreat=smoothstep(.39,1.03,edge);
  col*=1.-retreat*(.66-.4*d.w);
  col=mix(col,col*vec3(.80,.72,.63),.51*smoothstep(.68,1.09,col.r)*smoothstep(.19,.86,r));
  col+=jitter*.038;
  outColor=vec4(col,1.);
}`;
