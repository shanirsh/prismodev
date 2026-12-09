const CONTROLS = ['shield', 'enforce', 'context'];

function arms(design = 'ablation') {
  const arm = (id, enabled) => ({ id, ...Object.fromEntries(CONTROLS.map(name => [name, enabled.includes(name) ? 'on' : 'off'])) });
  if (design === 'shield-pilot') return [arm('baseline', []), arm('shield', ['shield'])];
  if (design !== 'ablation') throw new Error('Design must be shield-pilot or ablation');
  return [arm('baseline', []), ...CONTROLS.map(name => arm(name, [name])), arm('combined', CONTROLS), ...CONTROLS.map(name => arm(`without-${name}`, CONTROLS.filter(control => control !== name)))];
}

function design(manifest, name) {
  if (!manifest.tasks?.length || !Number.isInteger(manifest.trials) || manifest.trials < 1) throw new Error('A task manifest and positive trials are required');
  return { ...manifest, arms: arms(name), design: name, plannedAttempts: manifest.tasks.length * manifest.trials * arms(name).length };
}
module.exports = { arms, design };
