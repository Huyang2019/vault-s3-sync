import { CONFIG_PREFIX, isConfigPath } from './config-schema.js';
import { ENCRYPTED_PREFIX, PLUGIN_PREFIX, SWITCH_KEY, PLAIN_KEY, sha256 } from './s3.js';
import { headerKey, headerSize, mixedKey, manifestKey, objects, encryptedPath, openRemote, setupEncryption } from './encryption.js';
import { MIB, pathIssue, fold } from './sync.js';
import { noteText } from './merge.js';

const archiveKey = id => '.vault-s3-sync/retired-keys-v1/' + id;
const pluginPath = path => path.startsWith(PLUGIN_PREFIX) &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/.test(path.slice(PLUGIN_PREFIX.length));
const same = (a, b) => a && b && a.size === b.size && a.etag === b.etag;
const changed = () => Error('云端文件或切换状态已变化，请重新检查后继续。');
const encoder = new TextEncoder();
const marker = task => new TextEncoder().encode(JSON.stringify([task.token, task.id, task.encrypt])).buffer;

function plainFiles(inventory, configDir) {
  const files = new Map();
  for (const [path, item] of inventory) {
    if (pluginPath(path) || isConfigPath(path) || !pathIssue(path, configDir)) files.set(path, item);
  }
  return files;
}

// Settings only need the first eligible path. Never fetch file contents.
export async function hasLegacyPlaintext(raw, configDir, active) {
  const seen = new Set();
  let token;
  do {
    if (!active()) return false;
    const page = await raw.page(token, '1000', '');
    if (page.files.has(SWITCH_KEY) || page.files.has(PLAIN_KEY)) return false;
    if (plainFiles(page.files, configDir).size) return true;
    token = page.next;
    if (token && seen.has(token)) throw Error('S3 返回了重复的分页标记。');
    seen.add(token);
  } while (token);
  return false;
}

async function checkLock(raw, lock, task) {
  if (!lock) return;
  if (!task || lock.size !== marker(task).byteLength ||
      await sha256(await raw.get(SWITCH_KEY, lock)) !== await sha256(marker(task))) {
    throw Error('此目录有其他切换任务，请回到发起设备继续。');
  }
}

async function checkArchive(raw, inventory, id) {
  const key = archiveKey(id), item = inventory.get(key);
  if (!item || item.size !== headerSize || await sha256(await raw.get(key, item)) !== id) {
    throw Error('无法核验已归档的密钥文件，已暂停切换。');
  }
  return item;
}

function checkNamespace(inventory) {
  for (const key of inventory.keys()) {
    if (key.startsWith(ENCRYPTED_PREFIX) && !key.startsWith(objects) &&
        key !== mixedKey && key !== PLAIN_KEY && key !== headerKey && key !== SWITCH_KEY && key !== manifestKey) {
      throw Error('发现无法识别的加密对象，已暂停切换。请核对云笺版本。');
    }
  }
}

// Preview is read-only on the bucket. Ordinary plaintext sync must
// never accept an encrypted namespace.
export async function planSwitch(raw, storage, options, pending) {
  const { encrypt, pinned, password, confirmation, configDir, limitMiB } = options;
  const inventory = await raw.listForMigration();
  const lock = inventory.get(SWITCH_KEY);
  const mixedMarker = inventory.get(mixedKey);
  const mixed = Boolean(encrypt && options.mixed && !pending);
  if (mixedMarker && !mixed && !pending && !options.leavingMixed) {
    throw Error('此目录已启用混合同步，请同时开启端到端加密和混合同步。');
  }
  if (mixed && inventory.has(PLAIN_KEY)) throw Error('此目录仍有遗留密文，请先完成原目录切换。');
  if (pending && (pending.encrypt !== encrypt || (pinned && pending.id !== pinned))) {
    throw Error('请先完成上次的加密模式切换。');
  }
  await checkLock(raw, lock, pending);
  checkNamespace(inventory);
  const header = inventory.get(headerKey);
  let id = pending?.id || pinned;
  let secure;
  if (header) {
    if (password) id = await setupEncryption(raw, storage, password, confirmation, id, true);
    if (!id) throw Error('此目录已加密，请输入加密密码。');
    secure = await openRemote(raw, storage, id, false, true);
    if (!same(header, secure.header)) throw changed();
  } else {
    if ([...inventory.keys()].some(k => k.startsWith(ENCRYPTED_PREFIX) && k !== SWITCH_KEY)) throw changed();
    if (!encrypt && id) await checkArchive(raw, inventory, id);
    else if (!encrypt || id || lock) throw Error('加密信息缺失，已暂停切换。');
  }
  const plain = plainFiles(inventory, configDir);
  const encrypted = secure ? await secure.decodeListing(inventory) : new Map();
  for (const path of encrypted.keys()) {
    if (!pluginPath(path) && !isConfigPath(path) && pathIssue(path, configDir)) throw Error('无法安全迁移此加密路径 · ' + path);
  }
  const source = encrypt ? plain : encrypted;
  const target = encrypt ? encrypted : plain;
  const plainMarker = inventory.get(PLAIN_KEY);
  if (plainMarker && (plainMarker.size !== 64 || new TextDecoder().decode(await raw.get(PLAIN_KEY, plainMarker)) !== id)) throw changed();
  const skipped = new Set();
  for (const [path, item] of source) {
    if (mixed) {
      if (!mixedMarker && encrypted.has(path)) throw Error(path + ' · 云端同时存在明文和密文，请先处理同名冲突。');
      continue;
    }
    if (Math.max(item.size, target.get(path)?.size || 0) > limitMiB * MIB) {
      if (mixedMarker) throw Error(path + ' · 退出混合同步前请先调高传输上限，以免遗漏文件。');
      skipped.add(path);
      continue;
    }
    if (encrypt) {
      try { encryptedPath(raw.prefix, path); }
      catch (error) { throw Error(path + ' · ' + error.message); }
    }
  }
  return { raw, storage, secure, id, mixed, mixedMarker, lock, pending, encrypt, configDir, source, target, skipped, plainMarker };
}

async function verifyPair(path, bytes, to, item, existing = false) {
  const copy = await to.get(path, item);
  const hash = await sha256(bytes);
  if (copy.byteLength !== bytes.byteLength || await sha256(copy) !== hash) {
    if (existing) return null;
    throw Error('新写入的副本回读内容不同，已保留原件并暂停切换。');
  }
  return { size: bytes.byteLength, etag: item.etag, hash };
}

// Keep copies in the destination's normal, syncable file namespace. A
// duplicate plugin package must never appear as another installable plugin.
async function copyName(path, side, beside, plan, occupied) {
  // A settings conflict can contain private preferences. Never place a
  // duplicate among notes, or give it the key of an active setting.
  if (isConfigPath(path)) {
    const base = CONFIG_PREFIX + 'backup-' + (await sha256(encoder.encode(path))).slice(0, 16) + '-' + side;
    for (let i = 1; ; i++) {
      const name = base + '-' + i + '.json';
      if (occupied.files.has(fold(name)) || occupied.dirs.has(fold(name))) continue;
      if (plan.encrypt) encryptedPath(plan.raw.prefix, name);
      else if (encoder.encode(plan.raw.prefix + name).length > 1024) throw Error('设置副本路径过长，请缩短远端目录。');
      occupied.files.add(fold(name));
      return name;
    }
  }
  const plugin = pluginPath(path);
  const relative = plugin ? '插件包/' + path.slice(PLUGIN_PREFIX.length) : path;
  const label = side === 'plain' ? '明文' : '加密';
  const slash = relative.lastIndexOf('/'), dot = relative.lastIndexOf('.');
  const ext = dot > slash ? relative.slice(dot) : '';
  let base = (beside && !plugin ? '' : '云笺迁移备份/') + relative.slice(0, relative.length - ext.length);
  const fits = name => {
    if (pathIssue(name, plan.configDir)) return false;
    if (!plan.encrypt) return encoder.encode(plan.raw.prefix + name).length <= 1024;
    try { encryptedPath(plan.raw.prefix, name); return true; } catch { return false; }
  };
  for (let i = 1; ; i++) {
    let name = base + '（' + label + '副本' + (i === 1 ? '' : ' ' + i) + '）' + ext;
    if (!fits(name)) {
      base = '云笺迁移备份/' + (await sha256(encoder.encode(path))).slice(0, 16);
      name = base + '-' + label + '-' + i + ext;
      if (!fits(name)) throw Error('副本路径过长，请缩短文件名。');
    }
    const key = fold(name);
    if (!occupied.files.has(key) && !occupied.dirs.has(key)) {
      for (let pos = key.indexOf('/'); pos >= 0; pos = key.indexOf('/', pos + 1)) {
        const parent = key.slice(0, pos);
        if (occupied.files.has(parent)) throw Error('副本目录被同名文件占用 · ' + parent);
        occupied.dirs.add(parent);
      }
      occupied.files.add(key);
      return name;
    }
  }
}

function checkCopies(receipt, inventory) {
  for (const copy of receipt?.copies || []) {
    if (!same(inventory.get(copy.path), copy)) throw Error(copy.path + ' · 已校验的迁移副本发生变化，已暂停切换。');
  }
}

async function assertCopies(to, copies) {
  for (const copy of copies || []) await to.assertVersion(copy.path, copy);
}

// The journal stores versions, digests and copy names, never note text.
// Record the intended hash before replacing the destination so that a lost
// PUT response can be recovered without asking for a merge a second time.
async function resolveConflict(ctx, row, decision) {
  const { plan, from, to, guard, journal, done, occupied, limit } = ctx;
  const { path, canMerge } = row;
  const item = plan.source.get(path), other = plan.target.get(path);
  const sourceSide = plan.encrypt ? 'plain' : 'encrypted';
  const targetSide = plan.encrypt ? 'encrypted' : 'plain';
  const { choice } = decision;
  if (!['both', sourceSide, targetSide, 'merge'].includes(choice) ||
      (choice === 'merge' && (!canMerge || typeof decision.text !== 'string'))) throw changed();
  await guard();
  const source = await from.get(path, item), target = await to.get(path, other);
  const merged = choice === 'merge' && encoder.encode(decision.text).buffer;
  if (merged && merged.byteLength > limit) return null;
  const copies = [...(done.get(path)?.copies || [])];
  const backup = async (bytes, side) => {
    const hash = await sha256(bytes);
    if (copies.some(copy => copy.hash === hash && copy.size === bytes.byteLength)) return;
    const name = await copyName(path, side, choice === 'both', plan, occupied);
    const writing = { path: name, hash, size: bytes.byteLength };
    await journal.save(new Map([[path, { copies, writing }]]));
    await guard();
    const etag = await to.put(name, bytes);
    const receipt = await verifyPair(name, bytes, to, { etag, size: bytes.byteLength });
    copies.push({ path: name, ...receipt });
    await journal.save(new Map([[path, { copies }]]));
  };
  if (choice !== sourceSide) await backup(source, sourceSide);
  if (choice === sourceSide || merged) await backup(target, targetSide);
  if (choice === 'both' || choice === targetSide) {
    return { etag: other.etag, size: other.size, hash: await sha256(target), copies, source: item };
  }
  const bytes = merged || source;
  const intent = { copies, source: item, expected: await sha256(bytes) };
  await journal.save(new Map([[path, intent]]));
  await guard();
  await from.assertVersion(path, item);
  await assertCopies(to, copies);
  ctx.active();
  const etag = await to.put(path, bytes, other);
  const receipt = await verifyPair(path, bytes, to, { etag, size: bytes.byteLength });
  return { ...receipt, copies, source: item };
}

// The active key must remain available until all ciphertext is gone. Keep
// its password-wrapped bytes for versioned backups outside the active space.
async function retireKey(raw, inventory, id, guard) {
  const header = inventory.get(headerKey);
  const key = archiveKey(id);
  if (!inventory.has(key) && header) {
    const data = await raw.get(headerKey, header);
    if (await sha256(data) !== id) throw changed();
    const etag = await raw.put(key, data);
    inventory.set(key, { etag, size: data.byteLength });
  }
  const archive = await checkArchive(raw, inventory, id);
  const digest = inventory.get(manifestKey);
  if (digest) await raw.remove(manifestKey, digest, guard);
  if (header) await raw.remove(headerKey, header, async () => {
    await raw.assertVersion(key, archive);
    await guard();
  });
}

export async function runSwitch(plan, options, hooks) {
  const { raw, storage, encrypt, pending, source, target, configDir } = plan;
  const { active, progress, remember, journal } = hooks;
  let { secure, id, lock } = plan;
  if (plan.mixed) {
    active();
    if (!id) id = await setupEncryption(raw, storage, options.password, options.confirmation);
    let etag = plan.mixedMarker?.etag;
    if (!etag) {
      secure ??= await openRemote(raw, storage, id, false, true);
      active();
      etag = await secure.startMixed(source);
    }
    // Reopen with the same checks as a second device before saving settings.
    const remote = await openRemote(raw, storage, id);
    if (remote.marker?.etag !== etag) throw changed();
    return { id, mixed: true };
  }
  if (pending && pending.token !== hooks.token) throw changed();
  const done = await journal.load();
  const skipped = new Set(plan.skipped);
  const completed = [...done.keys()].filter(path => !source.has(path)).length;
  const total = completed + source.size;
  if (pending && total < pending.total) throw changed();
  for (const [path, entry] of done) {
    checkCopies(entry, target);
    if (!source.has(path) && !same(target.get(path), entry)) throw Error(path + ' · 已校验的目标发生变化，已暂停切换。');
  }
  let count = completed;
  const step = async (path, action) => {
    await progress.step({ stage: 'switch', action, path, done: count + skipped.size, total });
    active();
  };
  active();
  if (!pending && !source.size && !encrypt && !secure) return { id, count };
  // Fail before creating a key or a lock on services without safe deletion.
  await raw.prepareDelete();
  active();
  if (encrypt && !secure) {
    id = await setupEncryption(raw, storage, options.password, options.confirmation);
  } else await raw.verifyWrites();
  const task = { token: hooks.token, id, encrypt, total };
  await remember(task);
  active();
  if (encrypt && !secure) secure = await openRemote(raw, storage, id, false, true);
  active();
  if (!lock) {
    const data = marker(task);
    lock = { etag: await raw.put(SWITCH_KEY, data), size: data.byteLength };
    await checkLock(raw, lock, task);
  }
  const guard = async () => {
    active();
    await raw.assertVersion(SWITCH_KEY, lock);
    if (secure) await raw.assertVersion(headerKey, secure.header);
    active();
  };
  const from = encrypt ? raw : secure, to = encrypt ? secure : raw;
  const limit = options.limitMiB * MIB;
  const conflicts = [];
  const commit = async (path, item, receipt) => {
    // Persist before conditional deletion. A crash on either side of DELETE
    // leaves a verifiable destination and a re-listable source, never a gap.
    await journal.save(new Map([[path, receipt]]));
    done.set(path, receipt);
    await step(path, 'cleanup');
    await from.remove(path, item, async () => {
      await guard();
      await assertCopies(to, receipt.copies);
      await to.assertVersion(path, receipt);
      active();
    });
    count++;
  };
  await guard();
  for (const [path, item] of source) {
    if (skipped.has(path)) continue;
    await step(path, encrypt ? 'encrypt' : 'decrypt');
    try {
      const copy = target.get(path), prior = done.get(path);
      // A backup PUT may have succeeded just before a disconnect. Reuse it
      // only after reading that exact object back and verifying its digest.
      const writing = prior?.writing;
      if (writing && writing.size <= limit) {
        const saved = target.get(writing.path);
        if (saved?.size === writing.size && await sha256(await to.get(writing.path, saved)) === writing.hash) {
          prior.copies.push({ ...writing, etag: saved.etag });
          delete prior.writing;
          await journal.save(new Map([[path, prior]]));
        }
      }
      let receipt;
      if (copy && same(prior?.source, item) && same(copy, prior)) {
        receipt = prior;
      } else if (copy && prior?.expected && same(prior.source, item) &&
          await sha256(await to.get(path, copy)) === prior.expected) {
        receipt = { ...copy, hash: prior.expected, copies: prior.copies, source: item };
      } else if (!copy || item.size === copy.size) {
        const bytes = await from.get(path, item);
        if (!copy) await guard();
        const dest = copy || { etag: await to.put(path, bytes), size: bytes.byteLength };
        await step(path, 'verify');
        receipt = await verifyPair(path, bytes, to, dest, Boolean(copy));
      }
      if (!receipt) {
        conflicts.push({ path, plainSize: encrypt ? item.size : copy.size, encryptedSize: encrypt ? copy.size : item.size,
          canMerge: /\.md$/i.test(path) && Math.max(item.size, copy.size) <= 2 * MIB });
        continue;
      }
      if (prior?.copies) receipt.copies = prior.copies;
      await commit(path, item, receipt);
    } catch (error) {
      active();
      throw Error(path + ' · ' + error.message);
    }
  }

  if (conflicts.length) {
    await step('', 'resolve');
    await remember({ ...task, remaining: conflicts.length });
    const readNote = async row => {
      if (!row.canMerge || !conflicts.includes(row)) throw changed();
      await guard();
      const a = noteText(await from.get(row.path, source.get(row.path)));
      const b = noteText(await to.get(row.path, target.get(row.path)));
      return encrypt ? { plain: a, encrypted: b } : { plain: b, encrypted: a };
    };
    const choices = await hooks.resolveConflicts?.({ conflicts, encrypt, readNote });
    active();
    const occupied = { files: new Set([...source.keys(), ...target.keys()].map(fold)), dirs: new Set() };
    for (const key of occupied.files) {
      for (let pos = key.indexOf('/'); pos >= 0; pos = key.indexOf('/', pos + 1)) {
        occupied.dirs.add(key.slice(0, pos));
      }
    }
    const context = { plan, from, to, guard, journal, done, occupied, limit, active };
    for (const row of conflicts) {
      const { path } = row;
      const decision = choices?.get(path);
      if (!decision || decision.choice === 'skip') continue;
      await step(path, 'resolve');
      try {
        const receipt = await resolveConflict(context, row, decision);
        if (!receipt) skipped.add(path);
        else await commit(path, source.get(path), receipt);
      } catch (error) {
        active();
        throw Error(path + ' · ' + error.message);
      }
    }
    const remaining = total - count - skipped.size;
    if (remaining) {
      await remember({ ...task, remaining });
      return { count, remaining };
    }
  }

  await step('', 'finish');
  const final = await raw.listForMigration();
  if (!same(final.get(SWITCH_KEY), lock)) throw changed();
  checkNamespace(final);
  const plain = plainFiles(final, configDir);
  const encrypted = secure ? await secure.decodeListing(final) : new Map();
  const leftover = encrypt ? plain : encrypted;
  const destination = encrypt ? encrypted : plain;
  if (leftover.size !== skipped.size) throw changed();
  for (const path of skipped) {
    if (!same(leftover.get(path), source.get(path))) throw changed();
    if (target.has(path) ? !same(destination.get(path), target.get(path)) : destination.has(path)) throw changed();
  }
  const markerEntry = final.get(PLAIN_KEY);
  if ((markerEntry || plan.plainMarker) && !same(markerEntry, plan.plainMarker)) throw changed();
  const digests = new Map(done);
  const versions = new Map();
  for (const [path, receipt] of done) {
    if (skipped.has(path)) continue;
    if (!same(destination.get(path), receipt)) throw changed();
    checkCopies(receipt, destination);
    // Only original paths have a sync history. Backups are new files.
    versions.set(path, { etag: receipt.etag, digest: receipt.hash });
    for (const copy of receipt.copies || []) digests.set(copy.path, copy);
  }
  await guard();
  const mixed = final.get(mixedKey);
  if ((mixed || plan.mixedMarker) && !same(mixed, plan.mixedMarker)) throw changed();
  if (mixed) await raw.remove(mixedKey, mixed, guard);
  let retained = markerEntry;
  if (markerEntry && (encrypt || !skipped.size)) await raw.remove(PLAIN_KEY, markerEntry, guard);
  if (encrypt) {
    for (const path of skipped) digests.delete(path);
    await secure.publishDigests(digests, active);
  } else if (skipped.size) {
    // Keep the original key and ciphertext accessible for a future switch.
    if (!retained) retained = { etag: await raw.put(PLAIN_KEY, encoder.encode(id).buffer), size: 64 };
    if (new TextDecoder().decode(await raw.get(PLAIN_KEY, retained)) !== id) throw changed();
  } else {
    await retireKey(raw, final, id, guard);
  }
  await raw.remove(SWITCH_KEY, lock, async () => {
    active();
    if (encrypt || skipped.size) await raw.assertVersion(headerKey, secure.header);
    else await raw.assertMissing(headerKey);
    if (!encrypt && skipped.size) await raw.assertVersion(PLAIN_KEY, retained);
    else await raw.assertMissing(PLAIN_KEY);
  });
  progress.complete({ stage: 'switch', done: total, total, action: 'finish' });
  return { id, count, skipped: skipped.size, warning: encrypt && secure.digestWarning, versions };
}
