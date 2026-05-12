// Fixed map generator and applier
import * as CANNON from 'cannon-es';

// Create a deterministic fixed map based on the terrain dimensions
export function createFixedMap(terrain){
  const rows = terrain.segZ + 1;
  const cols = terrain.segX + 1;
  const mat = new Array(rows);
  for(let r=0;r<rows;r++){ mat[r] = new Array(cols).fill(0); }

  // center hill
  const centerX = 0, centerZ = 0;
  const maxRadius = Math.min(terrain.width, terrain.depth) * 0.4;
  for(let iz=0; iz<rows; iz++){
    for(let ix=0; ix<cols; ix++){
      const x = (ix/(cols-1) - 0.5) * terrain.width;
      const z = (iz/(rows-1) - 0.5) * terrain.depth;
      const dx = x - centerX; const dz = z - centerZ;
      const d = Math.hypot(dx,dz);
      // hill height falls off with distance
      let h = Math.max(0, (1 - (d / maxRadius))) * 6.0;
      // carve a river along the +Z axis at x ~ -6..+6
      const riverBand = Math.abs(x) < 3.5 ? -2.0 : 0.0;
      // add some terracing / bumps
      h += Math.sin(x*0.08) * 0.8 + Math.cos(z*0.06) * 0.6;
      mat[iz][ix] = Math.max(0, h + riverBand);
    }
  }

  // normalize so minimum >= 0
  let minH = Infinity;
  for(let iz=0; iz<rows; iz++) for(let ix=0; ix<cols; ix++) if(mat[iz][ix] < minH) minH = mat[iz][ix];
  if(isFinite(minH)) for(let iz=0; iz<rows; iz++) for(let ix=0; ix<cols; ix++) mat[iz][ix] -= minH;

  // define a simple river path down the center (z increasing)
  const path = [];
  for(let k=0;k<12;k++){ path.push({ x: 0, z: (k/11) * (terrain.depth*0.5) - terrain.depth*0.25 }); }

  // place one waterfall drop near the north side of the map
  const waterfalls = [ { x: 0, z: terrain.depth*0.45 - terrain.depth/2 } ];

  return { matrix: mat, path, waterfalls };
}

export function applyFixedMap(terrain, world, fixed){
  if(!terrain || !terrain.mesh || !terrain.elementSize) return;
  const matrix = fixed.matrix;
  terrain.matrix = matrix;

  // update visual geometry positions' Z values (buildTerrain set pos.z to heights)
  const geo = terrain.mesh.geometry;
  const pos = geo.attributes.position;
  let idx = 0;
  const rows = terrain.segZ + 1; const cols = terrain.segX + 1;
  for(let iz=0; iz<rows; iz++){
    for(let ix=0; ix<cols; ix++){
      const h = matrix[iz][ix];
      pos.setZ(idx, h);
      idx++;
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  // rebuild physics heightfield
  try{ if(terrain.hfBody && world){ world.removeBody(terrain.hfBody); terrain.hfBody = null; } }catch(e){}
  try{
    const hfShape = new CANNON.Heightfield(matrix, { elementSize: terrain.elementSize });
    const hfBody = new CANNON.Body({ mass: 0 });
    hfBody.addShape(hfShape);
    hfBody.position.set(-terrain.width/2, 0, -terrain.depth/2);
    hfBody.quaternion.setFromEuler(-Math.PI/2, 0, 0);
    if(world) world.addBody(hfBody);
    terrain.hfBody = hfBody;
  }catch(e){ console.warn('applyFixedMap: failed to create Heightfield', e); }

  // return applied features for caller use
  return { path: fixed.path || [], waterfalls: fixed.waterfalls || [] };
}
