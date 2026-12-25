// Finite arithmetic checks for Section 6.1. Signed integers denote basis axes.
const basis=[1,2,3], turns=[[1,3,-2],[-3,2,1],[2,-1,3]];
const at=(r,x)=>Math.sign(x)*r[Math.abs(x)-1];
const mul=(a,b)=>b.map(x=>at(a,x));
const spin=(r,j)=>{for(let k=0;k<(j+8)%4;k++)r=mul(r,turns[2]);return r};
const key=(r,h)=>r.join(',')+'/'+h;

function distances(r,h,mode){
  const queue=[[r,h,0]],dist=new Map([[key(r,h),0]]);
  for(const [a,b,n] of queue){
    function add(u,v){
      if(Math.abs(v)>1||dist.has(key(u,v)))return;
      dist.set(key(u,v),n+1);
      queue.push([u,v,n+1]);
    }
    for(const axis of turns) for(const j of [1,3])
      add(mul(j===1?axis:mul(axis,mul(axis,axis)),a),b);
    for(const j of [-1,1]){
      if(mode)add(a,b+j);
      if(mode===2)add(spin(a,j),b-j);
    }
  }
  return {dist,queue};
}

export function numbers(){
  const require=x=>{if(!x)throw Error('Enumeration mismatch')};
  const states=distances(basis,0,1).queue, bins=new Map();
  let max1=0,max2=0,ordered=0;
  for(const [a,h] of states){
    const world=distances(a,0,0).dist, one=distances(a,h,1).dist, both=distances(a,h,2).dist;
    // Each entry is a port normal and its first tangent.
    function ports(r,k){
      const z=r[2],x=r[0],c=-spin(r,k)[0];
      return [[-z,x],[x,-z],[z,c],[c,z]];
    }
    for(const [b,l] of states){
      const d1=one.get(key(b,l)),d2=both.get(key(b,l));
      require(d1===world.get(key(b,0))+Math.abs(l-h));
      let best=Infinity;
      for(let j=-3;j<=3;j++)best=Math.min(best,world.get(key(spin(b,-j),0))+Math.abs(j)+Math.abs(j+l-h));
      require(d2===best);max1=Math.max(max1,d1);max2=Math.max(max2,d2);ordered++;
      ports(a,h).forEach(([n,u],i)=>ports(b,l).forEach(([m,v],j)=>{
        if(m!==-n)return;
        const code=[n,i,j,u===v?1:u===-v?3:((Math.abs(n)%3+1===Math.abs(u)?1:-1)*n*u*v>0?2:4)].join('/');
        bins.set(code,(bins.get(code)||0)+1);
      }));
    }
  }
  require(bins.size===384&&[...bins.values()].every(n=>n===36));
  let rods=0;
  // Rotate the free end about the other end, alternating the pivot.
  for(const [d,e] of [[1,0],[2,0],[1.5,.5],[1.5,-.5],[4,0],[3,1]]){
    const dist=new Map(),queue=[[0,0,d,e,0]],seen=new Set();
    for(const [x,y,u,v,n] of queue){
      const k=[x,y,u,v,n%2].join();
      if(seen.has(k))continue;
      seen.add(k);
      if(u-x===d&&v-y===e&&!(n%2)&&!dist.has([x,y].join()))dist.set([x,y].join(),n);
      if(n>=20)continue;
      for(const sign of [1,-1])queue.push(n%2?[u-sign*(y-v),v+sign*(x-u),u,v,n+1]:[x,y,x-sign*(v-y),y+sign*(u-x),n+1]);
    }
    for(let a=-4;a<=4;a++)for(let b=-4;b<=4;b++){
      const k=[a*(-d-e)+b*(-d+e),a*(d-e)+b*(-d-e)].join();
      require(dist.get(k)===2*(Math.abs(a)+Math.abs(b)+(a<=0&&b<=0&&(a||b)?2:0)));rods++;
    }
  }
  let residues=0;
  for(let r=1;r<=16;r++){
    const D=r*r+1,left=new Set(),right=new Set(),mod=x=>(x%D+D)%D;
    for(let a=0;a<D;a++)for(let b=0;b<D;b++){
      left.add([mod(-r*a-b),mod(a-r*b)].join());
      right.add([mod(-a-r*b),mod(r*a-b)].join());
    }
    require(left.size===D&&right.size===D);
    for(let x=0;x<D;x++)for(let y=0;y<D;y++){
      const k=[x,y].join();
      require((left.has(k)&&right.has(k))===((!x&&!y)||(x===D/2&&y===D/2)));
      residues++;
    }
  }
  return {matrices:bins.size,multiplicity:36,ordered,max1,max2,rods,residues};
}

