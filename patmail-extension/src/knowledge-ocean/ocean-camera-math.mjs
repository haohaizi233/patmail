// Browser-safe camera pilot constants and perspective projection math.
// Shared by src/ Vue 2D fallback and scripts/ layout engine (zero Node built-ins).

export const LAYOUT_CAMERA_PILOT = Object.freeze({
  fovDeg: 42,
  position: Object.freeze([0, 4.4, 14.5]),
  lookAt: Object.freeze([0, 1.35, -8.0]),
  near: 0.2,
  far: 160,
  oceanSurfaceY: -1.35,
  sceneTransform: Object.freeze({
    translate: Object.freeze([0, 0, 0]),
    scale: 1,
  }),
})

export function projectWorldToScreen(point, width, height, cam = LAYOUT_CAMERA_PILOT) {
  const aspect = width / Math.max(1, height)
  const fovRad = (cam.fovDeg * Math.PI) / 180
  const f = 1 / Math.tan(fovRad / 2)

  const eye = cam.position
  const look = cam.lookAt
  let fx = look[0] - eye[0]
  let fy = look[1] - eye[1]
  let fz = look[2] - eye[2]
  const fLen = Math.hypot(fx, fy, fz) || 1
  fx /= fLen
  fy /= fLen
  fz /= fLen

  // Right = normalize(forward × up(0,1,0)) = normalize(-fz, 0, fx)
  let rx = -fz
  let ry = 0
  let rz = fx
  const rLen = Math.hypot(rx, ry, rz) || 1
  rx /= rLen
  rz /= rLen

  // Up = right × forward
  const ux = ry * fz - rz * fy
  const uy = rz * fx - rx * fz
  const uz = rx * fy - ry * fx

  const dx = point[0] - eye[0]
  const dy = point[1] - eye[1]
  const dz = point[2] - eye[2]

  const vx = dx * rx + dy * ry + dz * rz
  const vy = dx * ux + dy * uy + dz * uz
  const vz = dx * fx + dy * fy + dz * fz

  if (vz <= cam.near) {
    return { x: -9999, y: -9999, ndcX: -2, ndcY: -2, depth: vz, inFrustum: false }
  }

  const ndcX = (vx * f) / (aspect * vz)
  const ndcY = (vy * f) / vz
  const inFrustum = ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1 && vz >= cam.near && vz <= cam.far
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    ndcX,
    ndcY,
    depth: vz,
    inFrustum,
  }
}
