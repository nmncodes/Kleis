/**
 * Something nice to look at during a transfer: a napping cat. Tap it, and it
 * runs and jumps over balls of yarn. Drawn here instead of playing a video,
 * which would compete with the transfer for the connection.
 */

const PIXEL = 3;
const GROUND = 16;          // height of the floor
const CAT_X = 34;
const JUMP_SPEED = 345;     // px/s
const GRAVITY = 1050;       // px/s²
const START_SPEED = 150;    // px/s, rising with the score
const MAX_SPEED = 330;
const NAP_AFTER_MS = 6000;  // back to sleep if nobody plays on
const BEST_KEY = 'kleis-cat-best';

const HEAD = [
  '................#...#.',
  '#...............#####.',
  '##..............#-#-#.',
  '.#..............#####.',
  '.##..############.##..',
  '..################....',
  '...##############.....',
  '...##############.....',
];
const RUN = [
  [...HEAD, '...##.##...##.##......', '..##...##.##...##.....'],
  [...HEAD, '....####....####......', '.....##......##.......'],
].map(sprite);
const JUMP = sprite([...HEAD, '.###...........####...', '......................']);
const NAP = sprite([
  '................#...#.',
  '.....#######....#####.',
  '...###########.#######',
  '..##############--#--#',
  '.##############.#####.',
  '.####################.',
  '.###################..',
  '######################',
]);

export function startCat(canvas, caption) {
  const ctx = canvas.getContext('2d');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  let scene = 'nap';       // 'nap' | 'play' | 'over'
  let width = 0;
  let height = 0;
  let frame = 0;           // requestAnimationFrame id, 0 when stopped
  let last = 0;
  let clock = 0;           // seconds
  let y = 0;               // height of the cat above the floor
  let vy = 0;
  let distance = 0;
  let yarns = [];          // { x, r, passed }
  let score = 0;
  let best = loadBest();
  let overAt = 0;

  const say = (text) => { caption.textContent = text; };
  const bestText = () => (best ? ` · best ${best}` : '');

  function nap() {
    scene = 'nap';
    say(`Tap the cat to play while you wait${bestText()}`);
  }

  function play() {
    scene = 'play';
    y = vy = distance = score = 0;
    yarns = [];
    say('Tap to jump over the yarn');
  }

  function press() {
    if (scene === 'nap') play();
    else if (scene === 'play') { if (y === 0) vy = JUMP_SPEED; }
    else if (clock - overAt > 0.4) play(); // not by accident, from one tap too many
  }

  function bonk() {
    scene = 'over';
    overAt = clock;
    const record = score > best;
    if (record) { best = score; saveBest(best); }
    say(record ? `New best: ${score}! Tap to go again` : `Bonk! You jumped ${score}${bestText()}. Tap to go again`);
  }

  function step(dt) {
    clock += dt;
    if (scene === 'over' && (clock - overAt) * 1000 > NAP_AFTER_MS) nap();
    if (scene !== 'play') return;

    const speed = Math.min(MAX_SPEED, START_SPEED + score * 7);
    distance += speed * dt;
    y += vy * dt;
    vy -= GRAVITY * dt;
    if (y <= 0) { y = 0; vy = 0; }

    const newest = yarns.at(-1);
    if (!newest || newest.x < width - newest.gap) {
      yarns.push({ x: width + 20, r: 7 + Math.random() * 4, passed: false, gap: speed * (1.05 + Math.random() * 0.9) });
    }
    for (const yarn of yarns) {
      yarn.x -= speed * dt;
      // A little smaller than it looks, so near misses count as misses
      const touching = yarn.x + yarn.r > CAT_X + 14 && yarn.x - yarn.r < CAT_X + 48 && y < yarn.r * 1.5;
      if (touching) { bonk(); return; }
      if (!yarn.passed && yarn.x + yarn.r < CAT_X) {
        yarn.passed = true;
        say(`${++score}${bestText()}`);
      }
    }
    yarns = yarns.filter((yarn) => yarn.x > -20);
  }

  function draw() {
    const floor = height - GROUND;
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = '#ccc';
    ctx.beginPath();
    ctx.arc(width - 34, 24, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#111';
    ctx.beginPath();
    ctx.arc(width - 30, 21, 8, 0, Math.PI * 2);
    ctx.fill();
    for (let i = 0; i < 9; i++) {
      ctx.fillStyle = `rgb(255 255 255 / ${0.2 + 0.2 * Math.sin(clock * 1.3 + i * 2)})`;
      ctx.fillRect((i * 71 + 20) % Math.max(1, width - 60), (i * 29) % 46 + 6, 2, 2);
    }

    ctx.fillStyle = '#333';
    ctx.fillRect(0, floor, width, 1);
    for (let x = -(distance % 46); x < width; x += 46) ctx.fillRect(x, floor + 6, 12, 1);

    if (scene === 'nap') {
      const x = Math.round(width / 2 - NAP.width / 2);
      const breath = 1 + 0.04 * Math.sin(clock * 1.8);
      const h = NAP.height * breath;
      ctx.drawImage(NAP, x, floor - h, NAP.width, h);
      ctx.font = '12px monospace';
      for (let i = 0; i < 3; i++) {
        const t = (clock * 0.35 + i / 3) % 1;
        ctx.fillStyle = `rgb(255 255 255 / ${Math.sin(t * Math.PI) * 0.7})`;
        ctx.fillText('z', x + NAP.width + 2 + t * 16, floor - 24 - t * 34);
      }
      return;
    }

    for (const { x, r } of yarns) {
      ctx.fillStyle = '#d77';
      ctx.beginPath();
      ctx.arc(x, floor - r, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#7a3535';
      ctx.lineWidth = 1;
      for (const k of [0.35, 0.7]) {
        ctx.beginPath();
        ctx.arc(x, floor - r, r * k, x / r, x / r + 4);
        ctx.stroke();
      }
    }
    const cat = y > 0 ? JUMP : RUN[scene === 'over' ? 0 : Math.floor(distance / 22) % 2];
    ctx.drawImage(cat, CAT_X, Math.round(floor - cat.height - y));
  }

  function tick(now) {
    step(Math.min(0.05, (now - last) / 1000)); // a slow frame must not skip over a yarn
    last = now;
    draw();
    // Without motion: one still picture of the nap, unless they choose to play.
    frame = scene === 'nap' && calm.matches ? 0 : requestAnimationFrame(tick);
  }

  function run() {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  function resize() {
    const ratio = window.devicePixelRatio || 1;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.imageSmoothingEnabled = false;
    if (width) draw();
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    press();
    run();
  });
  canvas.addEventListener('keydown', (e) => {
    if (e.repeat || ![' ', 'Enter', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault(); // Space would scroll the page
    press();
    run();
  });

  nap();
  new ResizeObserver(resize).observe(canvas);
  // Costs nothing while the transfer screen isn't showing.
  new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) { run(); return; }
    cancelAnimationFrame(frame);
    frame = 0;
    if (scene !== 'nap') nap();
  }).observe(canvas);
}

/** '#' is fur, '-' a closed or dark eye, '.' nothing. */
function sprite(rows) {
  const canvas = document.createElement('canvas');
  canvas.width = rows[0].length * PIXEL;
  canvas.height = rows.length * PIXEL;
  const ctx = canvas.getContext('2d');
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c === '.') return;
    ctx.fillStyle = c === '#' ? '#e8e8e8' : '#111';
    ctx.fillRect(x * PIXEL, y * PIXEL, PIXEL, PIXEL);
  }));
  return canvas;
}

// Storage can be blocked, for example in private windows.
function loadBest() {
  try { return Number(localStorage.getItem(BEST_KEY)) || 0; } catch { return 0; }
}
function saveBest(score) {
  try { localStorage.setItem(BEST_KEY, score); } catch { /* fine */ }
}
