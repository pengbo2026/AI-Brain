const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const pauseKey = 'ai-brain.think-sky-paused';

export function initializeWorkspaceBackground(workspace) {
  const glass = workspace.querySelector('.eternal-glass');
  const toggle = workspace.querySelector('.eternal-motion');
  let paused = localStorage.getItem(pauseKey) === 'yes';
  let frame = 0;
  let pointerX = 0;
  let pointerY = 0;
  let releaseTimer;

  function resetPosition() {
    clearTimeout(releaseTimer);
    cancelAnimationFrame(frame);
    frame = 0;
    glass.style.removeProperty('--light-x');
    glass.style.removeProperty('--light-y');
  }
  function updateMotion() {
    const still = reducedMotion.matches || paused;
    glass.classList.toggle('is-still', still);
    toggle.hidden = reducedMotion.matches;
    toggle.title = paused ? '开启背景动效' : '暂停背景动效';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-pressed', String(paused));
    if (still) resetPosition();
  }
  function followPointer(event) {
    if (paused || reducedMotion.matches) return;
    clearTimeout(releaseTimer);
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const rect = glass.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      if (pointerX < rect.left || pointerY < rect.top) return resetPosition();
      const x = (pointerX - rect.left) / rect.width - .5;
      const y = (pointerY - rect.top) / rect.height - .5;
      glass.style.setProperty('--light-x', (x * Math.min(rect.width * .20, 150)).toFixed(1) + 'px');
      glass.style.setProperty('--light-y', (y * Math.min(rect.height * .18, 92)).toFixed(1) + 'px');
    });
  }
  function releasePointer(event) {
    if (event.pointerType === 'touch') {
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(resetPosition, 600);
    } else resetPosition();
  }
  toggle.addEventListener('click', () => {
    paused = !paused;
    localStorage.setItem(pauseKey, paused ? 'yes' : 'no');
    updateMotion();
  });
  workspace.addEventListener('pointermove', followPointer);
  workspace.addEventListener('pointerdown', followPointer);
  workspace.addEventListener('pointerleave', releasePointer);
  workspace.addEventListener('pointercancel', resetPosition);
  reducedMotion.addEventListener('change', updateMotion);
  updateMotion();

}

