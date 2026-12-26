#version 300 es
precision highp float;
in vec2 uv;
out vec4 fragment;
uniform sampler2D art;
uniform vec2 size;
uniform vec4 paper;  // Centre and dimensions of the front print in CSS pixels.
uniform vec3 orbit;  // The date uses the compact layout when the radius is zero.
uniform float dark, light;
uniform bool coatingPass, detail;
uniform vec2 printSize;
uniform float sourceAspect;

float luma(vec3 c) { return dot(c, vec3(.2126, .7152, .0722)); }
float soft(float x) { return exp(-x*x); }
float falloff(vec2 p) { return exp(-dot(p,p)); }
vec3 linearRGB(vec3 c) {
  c = clamp(c, 0., 1.);
  return mix(c/12.92, pow((c+.055)/1.055, vec3(2.4)), greaterThan(c, vec3(.04045)));
}
vec3 srgb(vec3 c) {
  c = clamp(c, 0., 1.);
  return mix(12.92*c, 1.055*pow(c, vec3(1./2.4))-.055, greaterThan(c, vec3(.0031308)));
}
vec3 diffuse(vec2 p, float level) {
  vec2 r = .34*exp2(level)/vec2(textureSize(art, 0));
  return .25*(textureLod(art, p-r, level).rgb + textureLod(art, p+r, level).rgb
            + textureLod(art, p+vec2(r.x,-r.y), level).rgb + textureLod(art, p+vec2(-r.x,r.y), level).rgb);
}
float edge(vec2 p, vec2 halfSize) {
  vec2 d = abs(p)-halfSize+11.;
  return length(max(d,0.))+min(max(d.x,d.y),0.)-11.;
}

// A fixed crop. Illumination cannot move the drawing or change its focal plane.
vec3 illustration(vec3 page, float center, float veil) {
  vec2 p = (uv-vec2(center,.52))*vec2(1.68, 1.22*size.y/size.x);
  p.x *= inversesqrt(1.+3.35*p.x*p.x);
  float key = smoothstep(.53,.89,luma(srgb(textureLod(art,vec2(.5,.29),6.).rgb)));
  p += vec2(.50,mix(.29,.45,key));

  float focus = (1.-smoothstep(.036,.165,abs(uv.x-center)))
              * (.38+.62*smoothstep(.0,.28,uv.y))*(1.-.93*smoothstep(.63,1.,uv.y));
  vec3 line = srgb(textureLod(art,p,.12+3.78*(1.-focus)).rgb);
  vec3 mid = srgb(diffuse(p,3.8));
  vec3 sky = srgb(diffuse(vec2(.46,.5)+vec2(.40*(uv.x-.6),.47*(uv.y-.5)),5.45));
  vec3 hue = sky-luma(sky);
  vec3 stock = mix(vec3(.724,.79,.953),vec3(.273,.342,.51),dark)
             + hue/max(.19,length(hue))*mix(.24,.178,dark);
  float right = smoothstep(.245,.86,uv.x);
  vec3 color = mix(page,stock,.036+.69*right);
  vec3 pigment = mix(mid,line,.13+.87*focus);
  float density = clamp(.20+.76*(1.-luma(line))+.36*luma(mid-line),0.,1.);
  vec3 ink = mix(vec3(.28,.33,.51),vec3(.019,.03,.079),dark);
  vec3 white = mix(vec3(1.),vec3(.56,.64,.77),dark);
  float amount = smoothstep(.34,.62,uv.x)*(1.-.59*smoothstep(.78,.985,uv.x));
  vec3 printColor = mix(white,ink,density)+.44*(pigment-luma(pigment));
  color = mix(color,printColor,amount*mix(.31,.25,dark)*(.69+.58*focus));
  color += .083*amount*(pigment-luma(pigment));
  return mix(color,page,veil);
}

// Premultiplied reflection only. Keep the printed image itself at native resolution.
vec4 printCoating() {
  vec2 span = printSize;
  float ratio = (span.x/span.y)/sourceAspect;
  vec2 crop = .5 + (uv-.5)*min(vec2(1.),vec2(ratio,1./ratio));
  float ink = luma(textureLod(art,crop,.55).rgb);
  float local = luma(textureLod(art,crop,2.75).rgb);
  float preserve = (1.-smoothstep(.25,.86,max(ink,local))) *
                   (1.-.60*smoothstep(.055,.30,abs(ink-local)));

  // A broad upper-left window reflected in a slightly curved satin surface.
  vec2 p = (uv-.5)*span;
  float radius = detail ? 7. : 11.;
  vec2 flatSize = span*.5-radius;
  vec2 edgeVector = p-clamp(p,-flatSize,flatSize);
  float depth = radius-length(edgeVector);
  vec2 outward = edgeVector/max(.001,length(edgeVector));
  vec2 slope = (uv-.45)*vec2(.405,.345);
  slope.x += .105*(uv.y-.36);
  float grain = fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))))-.5;
  vec3 n = normalize(vec3(slope+grain*vec2(.016,.009),1.));
  vec3 windowDir = normalize(vec3(-.45,-.32,1.));
  vec3 h = normalize(windowDir+vec3(0.,0.,1.));
  float roughness = .43+.028*grain;
  float a2 = pow(roughness,4.);
  float nh = max(0.,dot(n,h));
  float d = 1.+nh*nh*(a2-1.);
  float distribution = a2/(3.141593*d*d);
  float bevel = 1.-smoothstep(.0,2.1,depth);
  float facing = clamp(dot(outward,windowDir.xy)*1.9,0.,1.);
  float grazing = 1.-clamp(n.z-.80*bevel,.0,1.);
  float fresnel = .04+.96*pow(grazing,5.);
  // Keep the glancing reflection near the two lit edges, away from the centre of the print.
  float shoulder = 1.-smoothstep(.055,.38,uv.x*.51+uv.y*.65);
  float gloss = distribution*.04*(.47+.69*shoulder);
  float edgeLight = facing*soft((depth-2.)/4.8)*(.045+.12*shoulder);
  float surface = (gloss+edgeLight)*mix(1.,.76,dark)*preserve;
  float lip = bevel*fresnel*(.23+.77*facing) + .41*soft((depth-.85)/.45)*facing;
  float bright = clamp(surface+lip,0.,.76);
  float shade = .14*soft((depth-1.4)/.86)*(1.-facing);
  return vec4(vec3(.96,.98,1.)*bright + vec3(.07,.10,.17)*shade,bright+shade);
}

void main() {
  if (coatingPass) {
    fragment = printCoating();
    return;
  }
  vec2 p = uv*size;
  vec2 b = paper.zw*.5;
  // Match the mounted print on the left (-2 degrees) or the stacked print on the right (-3).
  vec2 tilt = detail ? vec2(.999391,.034899) : vec2(.99863,.052336);
  vec2 q = mat2(tilt.x,tilt.y,-tilt.y,tilt.x)*(p-paper.xy);
  vec3 page = mix(vec3(1.),vec3(.096,.136,.231),dark);
  float center = orbit.z>0. ? (orbit.x-2.54*orbit.z)/size.x : .69;
  float veil = .56*falloff((uv-vec2(.49,.30))/vec2(.114,.26));
  if (detail) {
    // Leave the title and actions on plain paper. Keep the drawing just left of the edition mark.
    center = (orbit.x-1.36*orbit.z)/size.x;
    float underText = 1.-smoothstep(center-.207,center-.025,uv.x);
    float stamp = falloff((p-orbit.xy)/max(orbit.z*.76,1.));
    veil = max(.95*underText,.63*stamp);
  } else if (orbit.z>0.) {
    vec2 a = (p-orbit.xy)/orbit.z;
    veil = max(veil,mix(.75,.79,dark)*falloff((a+vec2(1.50,.00))/vec2(.74,1.48)));
  }

  // Light transport starts after the illustration grade, in linear RGB.
  vec3 base = linearRGB(illustration(page,center,veil));
  if (detail) {
    vec3 sky = diffuse(vec2(.44,.16+.65*uv.y),5.6);
    float spill = 1.-smoothstep(paper.x,paper.x+paper.z, p.x);
    vec3 dye = (sky-luma(sky))/max(.18,length(sky-luma(sky)));
    vec3 mount = mix(vec3(.926,.948,.997),vec3(.142,.192,.317),dark)+dye*.078;
    base = mix(base,linearRGB(mount),.90*spill);
  }
  float daylight = falloff((uv-vec2(center-.021,.19))/vec2(.34,.81));
  float exposure = daylight*smoothstep(.14,.62,uv.x)*(1.-.73*veil);
  vec3 lightColor = vec3(1.,.983,.948);
  vec3 color = base*(1.-.23*exposure);
  color += exposure*light*lightColor*(.41*base+mix(.045,.035,dark));
  color = min(color, mix(vec3(1.),base+.13,dark));

  // The folded mount touches the page along the top and lifts slightly below.
  float lift = smoothstep(-1.,1.,q.y/b.y);
  float contact = soft(max(0.,edge(q-vec2(2.,4.),b))/5.5);
  float penumbra = soft(max(0.,edge(q-vec2(7.,9.+10.*lift),b))/(14.+21.*lift));
  float spread = soft(max(0.,edge(q-vec2(10.,18.),b))/59.);
  vec3 edgeColor = diffuse(clamp(.5+.46*q/b,.07,.93),4.42);
  vec3 reflected = edgeColor/(.22+luma(edgeColor));
  color += spread*min(reflected,vec3(1.6))*(.026+.060*light)*mix(1.,.58,dark);
  float shoulder = falloff((q/b-vec2(-1.,-.60))/vec2(.47,.86));
  color += shoulder*light*lightColor*mix(.23,.061,dark);
  vec2 inset = max(b-10.,vec2(0.));
  vec2 normal = q-clamp(q,-inset,inset);
  float away = smoothstep(-.91,.64,dot(normal,vec2(.54,.84))/max(.01,length(normal)));
  float shade = .21*contact + .23*penumbra + .11*spread;
  color *= 1.-shade*(.32+.68*away)*(.79+.36*light)*(detail ? .60 : 1.);

  if (!detail && orbit.z==0.) {
    float under = p.y-paper.y-b.y;
    color = mix(color,linearRGB(page),.83*smoothstep(-48.,19.,under)*soft((p.x-paper.x)/(paper.z*1.17)));
  }
  fragment = vec4(srgb(color),1.);
}
