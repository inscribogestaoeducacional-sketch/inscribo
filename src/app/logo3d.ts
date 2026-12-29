// Logo 3D da abertura do app (three.js). Carregada só no app, sob demanda.
import * as THREE from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import G from './glyph.json'

type Alvo = { x: number; y: number; h: number }
export type Logo3D = { girar: () => void; parar: () => void }

const COR = { t1: '#03907f', t2: '#014e48', barra: '#1fc39a' }

export function montarLogo3D(host: HTMLElement, alvo: () => Alvo, inicio?: () => Alvo): Logo3D {
  const calmo = matchMedia('(prefers-reduced-motion: reduce)').matches
  const r = new THREE.WebGLRenderer({ antialias: true, alpha: true })
  r.setPixelRatio(Math.min(devicePixelRatio, 2))
  r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 0.98
  r.outputColorSpace = THREE.SRGBColorSpace
  host.appendChild(r.domElement)
  const cena = new THREE.Scene()
  const pm = new THREE.PMREMGenerator(r)
  cena.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture
  cena.environmentIntensity = 0.42
  const cam = new THREE.PerspectiveCamera(30, 1, 0.1, 100); cam.position.set(0, 0, 9)

  const W = 1641, H = 1552, S = 1 / 760
  const P = (p: number[]) => new THREE.Vector2((p[0] - W / 2) * S, -(p[1] - H / 2) * S)
  const forma = (pts: number[][]) => new THREE.Shape(pts.map(P))
  const placa = () => {
    const w = W * S / 2, h = H * S / 2, k = 285 * S, s = new THREE.Shape()
    s.moveTo(-w + k, -h); s.lineTo(w - k, -h); s.quadraticCurveTo(w, -h, w, -h + k)
    s.lineTo(w, h - k); s.quadraticCurveTo(w, h, w - k, h); s.lineTo(-w + k, h)
    s.quadraticCurveTo(-w, h, -w, h - k); s.lineTo(-w, -h + k); s.quadraticCurveTo(-w, -h, -w + k, -h)
    return s
  }
  const tela = document.createElement('canvas'); tela.width = 4; tela.height = 256
  const cx = tela.getContext('2d')!; const gr = cx.createLinearGradient(0, 0, 0, 256)
  gr.addColorStop(0, COR.t1); gr.addColorStop(1, COR.t2); cx.fillStyle = gr; cx.fillRect(0, 0, 4, 256)
  const tex = new THREE.CanvasTexture(tela); tex.colorSpace = THREE.SRGBColorSpace
  tex.repeat.set(1 / (W * S), 1 / (H * S)); tex.offset.set(0.5, 0.5)

  const TD = 0.34
  const gPlaca = new THREE.ExtrudeGeometry(placa(), { depth: TD, bevelEnabled: true, bevelThickness: 0.07, bevelSize: 0.06, bevelSegments: 8, curveSegments: 28 })
  gPlaca.translate(0, 0, -TD)
  const mPlaca = new THREE.Mesh(gPlaca, new THREE.MeshPhysicalMaterial({ map: tex, roughness: 0.3, metalness: 0.05, clearcoat: 1, clearcoatRoughness: 0.1 }))
  const gA = new THREE.ExtrudeGeometry(G.a.map(s => forma(s.o)), { depth: 0.16, bevelEnabled: true, bevelThickness: 0.035, bevelSize: 0.018, bevelSegments: 4 })
  gA.translate(0, 0, 0.06)
  const mA = new THREE.Mesh(gA, new THREE.MeshPhysicalMaterial({ color: 0xfbfbfb, roughness: 0.28, clearcoat: 0.6, clearcoatRoughness: 0.2 }))
  const matBarra = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(COR.barra), roughness: 0.25, clearcoat: 1, clearcoatRoughness: 0.1 })
  const barras = G.bar.map(s => {
    const esq = Math.min(...s.o.map(p => p[0])) < 500
    const g = new THREE.ExtrudeGeometry(forma(s.o), { depth: 0.1, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.015, bevelSegments: 4 })
    g.translate(0, 0, esq ? 0.27 : 0.03); return new THREE.Mesh(g, matBarra)
  })
  const logo = new THREE.Group(); logo.add(mPlaca, mA, ...barras)
  const costas = new THREE.Group(); costas.add(mA.clone(), ...barras.map(b => b.clone()))
  costas.rotation.y = Math.PI; costas.position.z = -TD; logo.add(costas)
  const pivo = new THREE.Group(); pivo.add(logo); cena.add(pivo)
  const luz = new THREE.SpotLight(0xffffff, 90, 30, 0.45, 0.6, 1.2); luz.position.set(0, 7, 3.4); luz.target = pivo; cena.add(luz)
  const borda = new THREE.DirectionalLight(0xb8fff0, 1.4); borda.position.set(-4, 1.5, -3); cena.add(borda)
  const frente = new THREE.DirectionalLight(0xffffff, 0.4); frente.position.set(3, -1, 4); cena.add(frente)

  let rotY = 0, incX = 0, incY = 0, giro = 0, girado = 0, arrastando = false, lx = 0, arrasto = 0, vel = 0, vivo = true
  const el = r.domElement
  el.style.touchAction = 'pan-y'
  el.addEventListener('pointerdown', e => { arrastando = true; lx = e.clientX; el.setPointerCapture(e.pointerId) })
  el.addEventListener('pointermove', e => { if (!arrastando) return; vel = (e.clientX - lx) * 0.01; arrasto += vel; lx = e.clientX })
  const solta = () => { arrastando = false }; el.addEventListener('pointerup', solta); el.addEventListener('pointercancel', solta)
  const inclina = (e: DeviceOrientationEvent) => { if (e.gamma == null || e.beta == null) return; incY = Math.max(-1, Math.min(1, e.gamma / 35)); incX = Math.max(-1, Math.min(1, (e.beta - 45) / 40)) }
  addEventListener('deviceorientation', inclina)

  const ajusta = () => { const w = host.clientWidth, h = host.clientHeight; r.setSize(w, h, false); cam.aspect = w / Math.max(1, h); cam.updateProjectionMatrix() }
  const ro = new ResizeObserver(ajusta); ro.observe(host); ajusta()

  const pos = { x: 0, y: 0, s: 0 }; let pronto = false
  const t0 = performance.now(); let ultimo = t0
  const quadro = (agora: number) => {
    if (!vivo) return
    const dt = Math.min(0.05, (agora - ultimo) / 1000); ultimo = agora
    const t = (agora - t0) / 1000
    const vw = host.clientWidth || 1, vh = host.clientHeight || 1
    const meioH = Math.tan(THREE.MathUtils.degToRad(15)) * cam.position.z, meioW = meioH * cam.aspect
    const conv = (a: Alvo) => ({ x: ((a.x / vw) * 2 - 1) * meioW, y: -((a.y / vh) * 2 - 1) * meioH, s: (a.h / vh) * 2 * meioH / 2.15 })
    const fim = conv(alvo())
    if (!pronto) { const c = conv(inicio ? inicio() : alvo()); pos.x = c.x; pos.y = c.y; pos.s = c.s; pronto = true }
    // começa no tamanho do ícone da abertura e cresce até o lugar dela
    const k = calmo ? 1 : 1 - Math.pow(0.02, dt)
    pos.x += (fim.x - pos.x) * k; pos.y += (fim.y - pos.y) * k; pos.s += (fim.s - pos.s) * k
    if (!arrastando) { vel *= 0.92; arrasto += vel; arrasto *= 0.97; if (!calmo) rotY += dt }
    if (giro > girado) girado = Math.min(giro, girado + Math.max(0.01, (giro - girado) * 0.08)); else girado = giro
    const entrada = calmo ? 0 : Math.max(0, 1 - t / 1.1)
    pivo.rotation.y = -entrada * entrada * Math.PI * 2 + Math.sin(rotY * 0.5) * 0.28 * (1 - entrada) + arrasto + girado + incY * 0.35
    pivo.rotation.x = 0.06 + incX * 0.22
    pivo.scale.setScalar(Math.max(0.0001, pos.s))
    pivo.position.set(pos.x, pos.y + (calmo ? 0 : Math.sin(agora / 1300) * 0.04 * pos.s), 0)
    r.render(cena, cam)
    requestAnimationFrame(quadro)
  }
  requestAnimationFrame(quadro)
  return {
    girar: () => { giro += Math.PI * 2 },
    parar: () => { vivo = false; ro.disconnect(); removeEventListener('deviceorientation', inclina); r.dispose(); el.remove() },
  }
}
