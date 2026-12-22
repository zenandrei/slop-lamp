const $ = (id) => document.getElementById(id);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const send = (msg) => chrome.tabs.sendMessage(tab.id, msg).catch(() => null);

async function refresh() {
  const items = (await send({ type: 'list' })) || [];
  const of = (s) => items.filter((i) => i.status === s);
  const found = of('found'), clean = of('clean').length, open = of('open').length, failed = of('failed').length;
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const parts = [];
  if (found.length) parts.push(`${n(found.length, 'item carries', 'items carry')} a signal.`);
  if (clean) parts.push(`${n(clean, 'item has', 'items have')} none.`);
  if (open) parts.push(`${n(open, 'is', 'are')} still being checked.`);
  if (failed) parts.push(`${n(failed, "couldn't", "couldn't")} be checked.`);
  $('summary').textContent = parts.join(' ') || 'Nothing checked on this page yet.';
  const list = $('list');
  list.innerHTML = '';
  for (const it of found) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = `tone-${it.tone}`;
    b.innerHTML = `<i class="dot"></i><span class="t"></span><span class="s"></span>`;
    b.querySelector('.t').textContent = it.title;
    b.querySelector('.s').textContent = it.sub || it.url;
    b.title = it.url;
    b.addEventListener('click', () => { send({ type: 'reveal', id: it.id }); window.close(); });
    li.append(b);
    list.append(li);
  }
}

const settings = await chrome.storage.sync.get({ auto: true, showNone: false });
for (const k of ['auto', 'showNone']) {
  $(k).checked = settings[k];
  $(k).addEventListener('change', async () => {
    settings[k] = $(k).checked;
    await chrome.storage.sync.set({ [k]: settings[k] }); // open tabs listen for this
  });
}
$('scan').addEventListener('click', async () => { await send({ type: 'scan' }); setTimeout(refresh, 400); });
refresh();
setInterval(refresh, 1500);
