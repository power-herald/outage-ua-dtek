const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('extracts stabilizing notices independently and includes them in the hash', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-parse-test-'));
  const input = path.join(directory, 'input.html');
  const output = path.join(directory, 'output.json');
  const script = path.join(__dirname, '..', 'scripts', 'parse_fact.js');
  const parse = (notice) => {
    fs.writeFileSync(input, `<script>DisconSchedule.fact = {}; DisconSchedule.preset = {}</script>${notice}`);
    execFileSync(process.execPath, [script, '--region', 'test', '--in', input, '--out', output]);
    const result = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(result.lastUpdateStatus.ok, true);
    return result;
  };

  try {
    const inactive = parse('<p>стабілізаційні</p>');
    const active = parse('<div class="other m-attention__text"><p><span>СТАБІЛІЗАЦІЙНІ</span></p></div>');
    assert.equal(inactive.stabilizing.enabled, false);
    assert.equal(active.stabilizing.enabled, true);
    assert.equal(active.emergency.enabled, false);
    assert.notEqual(active.meta.contentHash, inactive.meta.contentHash);

    const emergency = parse('<div class="m-attention__text"><p><strong>екстрені</strong></p></div>');
    assert.equal(emergency.stabilizing.enabled, false);
    assert.equal(emergency.emergency.enabled, true);

    const existingBehavior = parse('<div class="m-attention__text"><p><strong>стабілізаційні</strong></p></div>');
    assert.equal(existingBehavior.stabilizing.enabled, true);
    assert.equal(existingBehavior.emergency.enabled, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('extracts district emergency text without changing general emergency detection', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-parse-test-'));
  const input = path.join(directory, 'input.html');
  const output = path.join(directory, 'output.json');
  const script = path.join(__dirname, '..', 'scripts', 'parse_fact.js');
  const parse = (notice) => {
    fs.writeFileSync(input, `<script>DisconSchedule.fact = {}; DisconSchedule.preset = {}</script>${notice}`);
    execFileSync(process.execPath, [script, '--region', 'test', '--in', input, '--out', output]);
    const result = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(result.lastUpdateStatus.ok, true);
    return result;
  };

  try {
    const general = parse('<div class="m-attention__text"><p><strong>екстрені</strong></p></div>');
    assert.deepEqual(general.emergency, { enabled: true, enabled_districts: null });

    const outside = parse('<div><strong>аварійне відключення</strong> в районі.</div>');
    assert.deepEqual(outside.emergency, { enabled: false, enabled_districts: null });

    const district = parse('<div class="m-attention__text"><p><span><strong>аварійне відключення</strong> в частині Деснянського&nbsp;району.</span></p></div>');
    assert.deepEqual(district.emergency, { enabled: false, enabled_districts: ' в частині Деснянського&nbsp;району.' });

    const changed = parse('<div class="m-attention__text"><p><strong>аварійне відключення</strong> в іншому районі.</p></div>');
    assert.notEqual(changed.meta.contentHash, district.meta.contentHash);

    const both = parse('<div class="m-attention__text"><p><strong>екстрені</strong> <strong>аварійне відключення</strong> в районі.</p></div>');
    assert.deepEqual(both.emergency, { enabled: true, enabled_districts: ' в районі.' });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('does not overwrite snapshots when the source page contains no extractable schedule', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-invalid-test-'));
  const input = path.join(directory, 'input.html');
  const output = path.join(directory, 'output.json');
  const script = path.join(__dirname, '..', 'scripts', 'parse_fact.js');
  const original = '{"regionId":"test","fact":{"existing":true}}\n';
  const run = () => execFileSync(process.execPath, [script, '--region', 'test', '--in', input, '--out', output]);

  try {
    fs.writeFileSync(output, original);
    fs.writeFileSync(input, '<html><body><div role="dialog">Temporary source error</div></body></html>');
    run();
    assert.equal(fs.readFileSync(output, 'utf8'), original);

    fs.writeFileSync(input, '<script>DisconSchedule.fact = {"partial": true}</script>');
    run();
    assert.equal(fs.readFileSync(output, 'utf8'), original);

    fs.rmSync(output);
    run();
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('parses schedule data while the maintenance popup is present', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-maintenance-test-'));
  const input = path.join(directory, 'input.html');
  const output = path.join(directory, 'output.json');
  const script = path.join(__dirname, '..', 'scripts', 'parse_fact.js');
  const original = '{"regionId":"test","fact":{"existing":true}}\n';

  try {
    fs.writeFileSync(output, original);
    fs.writeFileSync(input, [
      '<script>DisconSchedule.fact = {"fresh":true}; DisconSchedule.preset = {"data":[]}</script>',
      '<div role="dialog">',
      '<h2>Шановні клієнти!</h2>',
      '<p>Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні.</p>',
      '</div>',
    ].join(''));
    execFileSync(process.execPath, [script, '--region', 'test', '--in', input, '--out', output]);
    const result = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.deepEqual(result.fact, { fresh: true });
    assert.deepEqual(result.preset, { data: [] });
    assert.equal(result.lastUpdateStatus.ok, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('does not overwrite snapshots when a maintenance page cannot be parsed', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-maintenance-invalid-test-'));
  const input = path.join(directory, 'input.html');
  const output = path.join(directory, 'output.json');
  const script = path.join(__dirname, '..', 'scripts', 'parse_fact.js');
  const original = '{"regionId":"test","fact":{"existing":true}}\n';

  try {
    fs.writeFileSync(output, original);
    fs.writeFileSync(input, [
      '<script>DisconSchedule.fact = {"broken": }; DisconSchedule.preset = {"data":[]}</script>',
      '<div role="dialog">',
      '<p>Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні.</p>',
      '</div>',
    ].join(''));
    execFileSync(process.execPath, [script, '--region', 'test', '--in', input, '--out', output]);
    assert.equal(fs.readFileSync(output, 'utf8'), original);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('filters multiple GPV groups only for the selected region', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outage-gpv-test-'));
  const script = path.join(__dirname, '..', 'scripts', 'filter_gpv.mjs');
  const original = {
    fact: { data: { today: { 'GPV1.1': { 1: 'yes' }, 'GPV1.2': { 1: 'no' }, 'GPV2.1': { 1: 'maybe' } } }, update: 'today' },
    preset: { data: { 'GPV1.1': [1], 'GPV1.2': [2], 'GPV2.1': [3] }, update: 'week' },
    emergency: { enabled: false },
    stabilizing: { enabled: false },
    meta: { contentHash: 'original' },
  };
  const files = ['first.json', 'second.json'].map(name => path.join(directory, name));
  const run = (gpv, region) => execFileSync(process.execPath, [script, directory], { env: { ...process.env, GPV: gpv, REGION: region } });

  try {
    for (const file of files) fs.writeFileSync(file, JSON.stringify(original));
    run('', 'first');
    assert.deepEqual(JSON.parse(fs.readFileSync(files[0], 'utf8')), original);
    run('gpv1.2', '');
    assert.deepEqual(JSON.parse(fs.readFileSync(files[0], 'utf8')), original);
    run(' gpv1.1, GPV1.2 ', 'first');
    const result = JSON.parse(fs.readFileSync(files[0], 'utf8'));
    assert.deepEqual(result.fact.data.today, {
      'GPV1.1': { 1: 'yes' },
      'GPV1.2': { 1: 'no' },
    });
    assert.deepEqual(result.preset.data, { 'GPV1.1': [1], 'GPV1.2': [2] });
    assert.equal(result.fact.update, 'today');
    assert.equal(result.preset.update, 'week');
    assert.notEqual(result.meta.contentHash, 'original');
    assert.deepEqual(JSON.parse(fs.readFileSync(files[1], 'utf8')), original);
    assert.throws(() => run('GPV1.1,invalid', 'first'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});