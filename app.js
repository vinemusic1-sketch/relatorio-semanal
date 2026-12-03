import { openCamera } from './camera.js?v=29';
import { renderSheets, makePDF, makeWord, makeEditableWord, projectProgress, groupedPages } from './exports.js?v=52';
const $ = id => document.getElementById(id);
const create = (tag, text) => {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
};
const fields = [
  ['department','Gerência','E&O'], ['origin','Origem da ação','Resumo Semanal de Atividades'],
  ['reference','Código de referência da ação','N/A'], ['type','Tipo da ação','Informativo Semanal'],
  ['owner','Responsável pela ação',''], ['reportDate','Data',''], ['evidence','Tipo de evidência','Foto / Imagem'],
  ['summary','Descrição da ação','Registro Semanal de Atividades']
];
const emptyPage = () => Array.from({length:4}, () => ({date:'', company:'', place:'', description:'', activity:'', discipline:'', progress:'', serviceProgress:'', image:null}));
const iso = d => [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
const parse = d => new Date(d+'T12:00:00');
const fmt = d => d ? d.split('-').reverse().join('/') : '';
function shift(date, days) {
  const d = parse(date);
  d.setDate(d.getDate()+days);
  return iso(d);
}
const friday = d => shift(d, -((parse(d).getDay()+2)%7));
const period = d => fmt(d)+' a '+fmt(shift(d,6));
const reports = new Map();
const companyKey = 'rl-companies';
const placeKey = 'rl-places';
function loadList(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(saved)) return saved.filter(name => typeof name === 'string');
  } catch {}
  return [];
}
const history = {company:loadList(companyKey), place:loadList(placeKey)};
const historyKey = {company:companyKey, place:placeKey};
const cleanName = name => name.trim().replace(/\s+/g,' ');
function savedOptions(key) {
  const names = new Map();
  function include(name) {
    const clean = cleanName(name);
    if (clean) names.set(clean.toLocaleLowerCase('pt-BR'),clean);
  }
  history[key].forEach(include);
  for (const report of reports.values()) {
    for (const slot of report.pages.flat()) include(slot[key] || '');
  }
  return [...names.values()].sort((a,b) => a.localeCompare(b,'pt-BR'));
}
function remember(key) {
  history[key] = savedOptions(key);
  try { localStorage.setItem(historyKey[key],JSON.stringify(history[key])); } catch {}
}
// Último valor usado antes desta foto: primeiro na semana atual, depois nas semanas anteriores.
function lastValue(key,report,slot) {
  const own = report.pages.flat();
  const before = own.slice(0,own.indexOf(slot)).reverse();
  for (const item of before) if (item[key]?.trim()) return item[key];
  const older = [...reports.values()].filter(item => item !== report).sort((a,b) => b.start.localeCompare(a.start));
  for (const item of older) {
    for (const previous of item.pages.flat().reverse()) if (previous[key]?.trim()) return previous[key];
  }
  for (const item of own.slice(own.indexOf(slot)+1)) if (item[key]?.trim()) return item[key];
  return '';
}
// Data da foto gravada pela câmera (EXIF DateTimeOriginal), quando existir.
async function exifDate(file) {
  try {
    const view = new DataView(await file.slice(0,262144).arrayBuffer());
    if (view.getUint16(0) !== 0xFFD8) return '';
    let offset = 2;
    while (offset < view.byteLength-10) {
      const marker = view.getUint16(offset);
      if ((marker & 0xFF00) !== 0xFF00) break;
      const length = view.getUint16(offset+2);
      if (marker === 0xFFE1 && view.getUint32(offset+4) === 0x45786966) {
        const tiff = offset+10, little = view.getUint16(tiff) === 0x4949;
        const u16 = at => view.getUint16(tiff+at,little), u32 = at => view.getUint32(tiff+at,little);
        const read = ifd => {
          const entries = {};
          for (let i=0, count=u16(ifd); i<count; i++) {
            const entry = ifd+2+i*12;
            entries[u16(entry)] = {count:u32(entry+4), at:entry+8};
          }
          return entries;
        };
        const ascii = entry => {
          if (!entry) return '';
          const start = entry.count > 4 ? u32(entry.at) : entry.at;
          let text = '';
          for (let i=0; i<entry.count-1; i++) text += String.fromCharCode(view.getUint8(tiff+start+i));
          return text;
        };
        const main = read(u32(4));
        let value = '';
        if (main[0x8769]) {
          const exif = read(u32(main[0x8769].at));
          value = ascii(exif[0x9003]) || ascii(exif[0x9004]);
        }
        value ||= ascii(main[0x0132]);
        const match = /^(20\d{2}):(\d{2}):(\d{2})/.exec(value);
        return match ? match[1]+'-'+match[2]+'-'+match[3] : '';
      }
      offset += 2+length;
    }
  } catch {}
  return '';
}

const headerKey = 'rl-default-header';
let headerDefaults = {};
try {
  headerDefaults = JSON.parse(localStorage.getItem(headerKey) || '{}') || {};
} catch {
  // Existing weekly reports remain available if browser preferences cannot be read.
}

let db, current, sheets = [], wordFile, fixedWordFile, pdfFile, eligible = false;
const pending = new Set();
const setStatus = value => { $('status').textContent = value; };
function requestResult(request) {
  return new Promise((resolve,reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function save(report) {
  try {
    const tx = db.transaction('reports','readwrite');
    tx.objectStore('reports').put(report);
    setStatus('Salvando neste dispositivo…');
    tx.oncomplete = () => setStatus('Salvo neste dispositivo');
    tx.onerror = tx.onabort = () => setStatus('Falha ao salvar. Confira o espaço disponível neste dispositivo.');
    } catch {
    setStatus('Armazenamento local indisponível neste navegador.');
  }
}
function refreshWeeks() {
  const dates = [...new Set([current.start,...reports.keys()])].sort().reverse();
  $('weeks').replaceChildren(...dates.map(date => new Option(period(date),date)));
  $('weeks').value = current.start;
}
function openWeek(date) {
  flushAll();
  const start = friday(date);
  const previous = [...reports.values()].sort((a,b) => b.start.localeCompare(a.start));
  const defaults = Object.fromEntries(fields.map(([key,,value]) => {
    if (key === 'reportDate') return [key,shift(start,-1)];
    const saved = previous.find(report => report.details[key]?.trim());
    return [key,headerDefaults[key]?.trim() || saved?.details[key] || value];
  }));
  current = reports.get(start) ?? {start, details:defaults, pages:[emptyPage()]};
  for (const [key,value] of Object.entries(defaults)) {
    if (!current.details[key]?.trim()) current.details[key] = value;
  }

  $('date').value = date;
  $('period').textContent = period(start)+' · sexta-feira a quinta-feira';
  refreshWeeks();
  renderEditor();
}
function editField(label, value, type, onChange) {
  const wrapper = create('label',label);
  const input = create(type === 'textarea' ? 'textarea' : 'input');
  if (type !== 'textarea') input.type = type;
  input.value = value;
  input.addEventListener('input', () => onChange(input.value));
  wrapper.append(input);
  return wrapper;
}
const saveTimers = new Map();
function flush(report) { if (!report || !saveTimers.has(report.start)) return; clearTimeout(saveTimers.get(report.start)); saveTimers.delete(report.start); save(report); }
function persist(report, delayed=false) {
  reports.set(report.start,report);
  clearTimeout(saveTimers.get(report.start)); saveTimers.delete(report.start);
  if(delayed) { saveTimers.set(report.start,setTimeout(()=>flush(report),700)); } else save(report);
}
function flushAll(){ for(const report of reports.values()) flush(report); }
window.addEventListener('pagehide',flushAll);
document.addEventListener('visibilitychange',()=>{if(document.hidden)flushAll();});
function photoButton(title, camera, onFile) {
  const input = create('input');
  input.type = 'file';
  input.accept = 'image/*';
  if (camera) input.setAttribute('capture','environment');
  input.hidden = true;
  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (file) onFile(file);
  };
  const button = create('button',title);
  button.onclick = () => input.click();
  return [button,input];
}
async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = 1;
    const canvas = create('canvas');
    canvas.width = Math.max(1,Math.round(image.width*scale));
    canvas.height = Math.max(1,Math.round(image.height*scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    const stampHeight = Math.ceil(image.height*.33);
    const stampScale = Math.min(1,2400/image.width);
    const stamp = create('canvas');
    stamp.width = Math.max(1,Math.round(image.width*stampScale));
    stamp.height = Math.max(1,Math.round(stampHeight*stampScale));
    stamp.getContext('2d').drawImage(image,0,image.height-stampHeight,image.width,stampHeight,0,0,stamp.width,stamp.height);
    return {url:canvas.toDataURL('image/jpeg',.95),width:canvas.width,height:canvas.height,stamp:stamp.toDataURL('image/jpeg',.93)};
  } finally {
    URL.revokeObjectURL(url);
  }
}
// ---- Estado de cada foto (não é salvo) ----
const slotState = new WeakMap();
const stateOf = slot => {
  if (!slotState.has(slot)) slotState.set(slot,{version:0,text:'',message:'',reading:false});
  return slotState.get(slot);
};
const cellUpdaters = new WeakMap();
let formUpdater = () => {};
const canReplace = (slot,key) => !slot[key]?.trim() || Boolean(slot.auto?.[key]);
function setAuto(slot,key,value,source) {
  slot[key] = value;
  if(key==='progress')slot.progressUpdated=Date.now();
  slot.auto ??= {};
  slot.auto[key] = source;
}
function refreshSlot(slot) {
  cellUpdaters.get(slot)?.();
  if (sheet.slot === slot) sheet.sync();
}
// Campos preenchidos automaticamente podem ser trocados por uma leitura melhor; os digitados, nunca.
let editRefreshTimer;
function userChange(slot,report,key,value) {
  slot[key] = value;
  if(key==='progress'){const stamp=Date.now();for(const other of report.pages.flat()){if(other===slot||(slot.activity&&other.activity===slot.activity&&(other.discipline||'')===(slot.discipline||''))){other.progress=value;other.progressUpdated=stamp;cellUpdaters.get(other)?.();}}}
  slot.auto ??= {};
  slot.auto[key] = false;
  if (key !== 'date' && !slot.date) setAuto(slot,'date',iso(new Date()),'today');
  persist(report,true);
  clearTimeout(editRefreshTimer);
  editRefreshTimer=setTimeout(()=>{cellUpdaters.get(slot)?.();if(current===report)formUpdater();},250);
}
async function readStamp(slot,report,photo,version,manual=false) {
  const state = stateOf(slot);
  state.reading = true;
  state.message = 'Lendo o carimbo da foto…';
  refreshSlot(slot);
  try {
    if(photo.stampDescription){state.text=photo.stampText||photo.stampDescription;if(manual||!slot.description?.trim()){userChange(slot,report,'description',photo.stampDescription);state.message='Descrição do carimbo preenchida.';}else state.message='Descrição existente preservada. Use Copiar carimbo para substituir.';return;}
    const {readStampInfo} = await import('./stamp.js?v=29');
    const result = await readStampInfo(photo,{places:savedOptions('place'),companies:savedOptions('company')});
    if (version !== state.version || slot.image !== photo) return;
    state.text = result.text;photo.stampText=result.text;persist(report);
    const filled = [];
    if (result.date && ((canReplace(slot,'date') && slot.auto?.date !== 'exif') || (manual && slot.auto?.date))) {
      setAuto(slot,'date',result.date,'stamp'); filled.push('Dia');
    }
    if (result.place && canReplace(slot,'place')) { setAuto(slot,'place',result.place,'stamp'); filled.push('Local'); }
    if (result.company && canReplace(slot,'company')) { setAuto(slot,'company',result.company,'stamp'); filled.push('Empresa'); }
    const norm=s=>String(s||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]/g,'');
    const excluded=[norm(slot.place),norm(slot.company)].filter(Boolean);
    const lines=(result.text||'').split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!/^(GPS|latitude|longitude)\b/i.test(s)&&!/\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|\d{1,2}:\d{2}|-?\d+[.,]\d{4,}/.test(s)&&!excluded.includes(norm(s))&&/\p{L}{3}/u.test(s));
    const description=[...new Map(lines.map(s=>[norm(s),s])).values()].join('\n');
    if(description&&(manual||!slot.description?.trim())){userChange(slot,report,'description',description);filled.push('Descrição');}
    if (filled.length) {
      persist(report);
      state.message = filled.join(', ')+' lido'+(filled.length > 1 ? 's' : '')+' do carimbo. Confira e ajuste se precisar.';
    } else if (state.text) {
      state.message = 'Texto reconhecido, mas sem dados novos. Use Copiar texto do carimbo para reutilizá-lo.';
    } else {
      state.message = 'Não foi possível identificar texto legível no carimbo.';
    }
  } catch {
    if (version === state.version) state.message = 'Não foi possível ler o carimbo. Ajuste Dia, Empresa e Local se precisar.';
  } finally {
    if (version === state.version) state.reading = false;
    refreshSlot(slot);
  }
}
function addPhoto(slot,report,file,capture=null) {
  const state = stateOf(slot);
  const version = ++state.version;
  state.text = '';
  state.message = 'Preparando a foto…';
  state.reading = true;
  refreshSlot(slot);
  const task = Promise.all([resizePhoto(file),exifDate(file)]).then(async ([photo,taken]) => {
    if (version !== state.version) return;
    slot.image = photo;
    if(capture){photo.original=capture.original;photo.capturedAt=capture.capturedAt;photo.gps=capture.gps;photo.stampDescription=capture.stampDescription;photo.stampText=capture.stampText;state.text=capture.stampText;}
    if(capture) setAuto(slot,'date',capture.date,'capture');
    else if (canReplace(slot,'date')) setAuto(slot,'date',taken || iso(new Date()),taken ? 'exif' : 'today');
    for (const key of ['company','place']) {
      if (!slot[key]?.trim()) {
        const previous = lastValue(key,report,slot);
        if (previous) setAuto(slot,key,previous,'last');
      }
    }
    persist(report);
    refreshSlot(slot);
    if(capture){if(photo.stampDescription&&!slot.description?.trim())userChange(slot,report,'description',photo.stampDescription);state.reading=false;state.message='Timestamp registrado na captura.';refreshSlot(slot);}else await readStamp(slot,report,photo,version);
  }).catch(() => {
    state.reading = false;
    state.message = 'Não foi possível abrir essa imagem. Tente outra foto.';
    refreshSlot(slot);
  }).finally(() => pending.delete(task));
  pending.add(task);
}
function removePhoto(slot,report) {
  const state = stateOf(slot);
  state.version++;
  state.text = state.message = '';
  state.reading = false;
  slot.image = null;
  persist(report);
  refreshSlot(slot);
}

// ---- Seletores de foto: o quadro abre o menu do sistema; Câmera abre a câmera direto ----
let photoTarget = null;
const [,pickerInput] = photoButton('Foto',false,file => photoTarget && choosePhoto(file));
const [,cameraInput] = photoButton('Câmera',true,file => photoTarget && choosePhoto(file));
document.body.append(pickerInput,cameraInput);
function choosePhoto(file) {
  const {slot,report,label} = photoTarget;
  addPhoto(slot,report,file);
  sheet.open(slot,report,label);
}
function askPhoto(slot,report,label,camera=false) {
  if(!slot.image && !slot.date){setAuto(slot,'date',iso(new Date()),'today');persist(report,true);}
  photoTarget = {slot,report,label};
  openCamera({place:slot.place || lastValue('place',report,slot),company:slot.company || lastValue('company',report,slot),owner:report.details.owner || ''},(file,capture)=>{addPhoto(slot,report,file,capture);sheet.open(slot,report,label)},()=>cameraInput.click(),()=>pickerInput.click());
}

// ---- Folha de edição de uma foto ----
const sheet = (() => {
  const dialog = create('dialog');
  dialog.className = 'slot-sheet edit-sheet';
  const title = create('h3');
  const close = create('button','Concluir');
  close.className = 'primary';
  const head = create('div');
  head.className = 'sheet-head';
  head.append(title,close);
  const preview = create('img');
  preview.alt = '';
  const status = create('p');
  status.className = 'stamp-status';
  status.setAttribute('role','status');
  const inputs = {};
  const field = (label,key,type,picker) => {
    const wrapper = create('label',label);
    const line = create('div');
    line.className = 'pick-line';
    const input = create(type === 'textarea' ? 'textarea' : 'input');
    if (type !== 'textarea') input.type = type;
    if (type === 'text') input.autocomplete = 'off';
    input.addEventListener('input',() => {if(api.slot && (!['progress','serviceProgress'].includes(key) || input.value==='' || (input.validity.valid && Number.isFinite(Number(input.value))))) userChange(api.slot,api.report,key,input.value);});
    line.append(input);
    if (picker) {
      const chooser = create('select');
      chooser.className = 'pick';
      chooser.setAttribute('aria-label','Escolher '+label.toLocaleLowerCase('pt-BR')+' já usado');
      const fill = () => chooser.replaceChildren(new Option('▾',''),...savedOptions(key).map(name => new Option(name,name)));
      chooser.onfocus = chooser.onpointerdown = fill;
      chooser.onchange = () => {
        if (!chooser.value) return;
        input.value = chooser.value;
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new Event('change'));
        chooser.value = '';
      };
      input.addEventListener('change',() => { if (cleanName(input.value)) { remember(key); fill(); } });
      fill();
      line.append(chooser);
    }
    wrapper.append(line);
    inputs[key] = input;
    return wrapper;
  };
  const description = field('Descrição da atividade','description','textarea');
  const activity = field('Projeto (título)','activity','text');
  const reuse=create('select');reuse.setAttribute('aria-label','Histórico de títulos');
  const reuseDescription=create('select');reuseDescription.setAttribute('aria-label','Histórico de descrições');
  const historical=()=>[...reports.values()].sort((a,b)=>b.start.localeCompare(a.start)).flatMap(report=>report.pages.flat().slice().reverse()).filter(slot=>slot!==api.slot);
  let titles=[], descriptions=[];
  function fillHistory(){
    const rows=historical();
    const unique=(items,key)=>[...new Map(items.filter(x=>x[key]?.trim()).reverse().map(x=>[x[key].trim().toLocaleLowerCase('pt-BR'),x])).values()].reverse();
    titles=unique(rows,'activity');
    const title=api.slot?.activity?.trim().toLocaleLowerCase('pt-BR');
    const matching=title?rows.filter(x=>x.activity?.trim().toLocaleLowerCase('pt-BR')===title&&(!api.slot?.discipline||x.discipline===api.slot.discipline)):rows;
    descriptions=unique(matching,'description');
    reuse.replaceChildren(new Option('Escolher título anterior…',''),...titles.map((slot,i)=>new Option(slot.activity,String(i))));
    reuseDescription.replaceChildren(new Option('Escolher descrição anterior…',''),...descriptions.map((slot,i)=>new Option(slot.description,String(i))));
  }
  reuse.onfocus=fillHistory;
  reuseDescription.onfocus=fillHistory;
  reuse.onchange=()=>{
    if(reuse.value===''||!api.slot)return;
    const previous=titles[Number(reuse.value)];if(!previous)return;
    userChange(api.slot,api.report,'activity',previous.activity);
    userChange(api.slot,api.report,'discipline',previous.discipline||'');
    if(['progress'].some(k=>previous[k]!=null&&previous[k]!=='')){
      if(confirm('Recuperar também os percentuais anteriores desta atividade?')){
        for(const key of ['progress'])userChange(api.slot,api.report,key,String(previous[key]??''));
      }
    }
    api.sync(true);fillHistory();
  };
  reuseDescription.onchange=()=>{
    if(reuseDescription.value===''||!api.slot)return;
    const previous=descriptions[Number(reuseDescription.value)];if(!previous)return;
    userChange(api.slot,api.report,'description',previous.description);
    api.sync(true);reuseDescription.value='';
  };
  description.append(reuseDescription);
  activity.append(reuse);
  const discipline=field('Disciplina','discipline','text');const disciplineList=create('datalist');disciplineList.id='discipline-options';for(const name of ['Elétrica','Instrumentação','Civil','Mecânica','Automação','Outra'])disciplineList.append(new Option(name,name));inputs.discipline.setAttribute('list',disciplineList.id);discipline.append(disciplineList);
  const progress = field('Avanço da disciplina (%)','progress','number');
  inputs.progress.min='0'; inputs.progress.max='100'; inputs.progress.step='1'; inputs.progress.inputMode='numeric'; inputs.progress.placeholder='Não informado';
  inputs.progress.addEventListener('change',()=>{if(api.slot){const v=inputs.progress.value;const normalized=v===''?'':String(Math.max(0,Math.min(100,Math.round(Number(v)))));inputs.progress.value=normalized;userChange(api.slot,api.report,'progress',normalized);}});
  const grid = create('div');
  grid.className = 'sheet-grid';
  grid.append(field('Dia','date','date'),field('Empresa','company','text',true));
  const place = field('Local','place','text',true);
  place.classList.add('sheet-place');
  const tools = create('div');
  tools.className = 'actions tools';
  const change = create('button','Trocar foto');
  const camera = create('button','Câmera Timestamp');
  const original = create('button','Salvar foto na galeria');
  original.onclick=()=>{if(api.slot?.image)savePhoto(api.slot.image);};
  const read = create('button','Ler carimbo');
  const copy = create('button','Copiar carimbo para descrição');
  const remove = create('button','Remover foto');
  tools.append(change,camera,original,read,copy,remove);
  const content=create('div');content.className='edit-content';
  const service=field('Avanço do serviço (%)','serviceProgress','number');Object.assign(inputs.serviceProgress,{min:'0',max:'100',step:'1',inputMode:'numeric',placeholder:'Não informado'});content.append(preview,status,grid,place,activity,discipline,progress,description,service,tools);
  dialog.append(head,content);
  const viewport=window.visualViewport;
  function fitEditor(){
    if(!dialog.open)return;
    const h=viewport?.height||window.innerHeight;
    dialog.style.setProperty('--edit-height',h+'px');
    dialog.style.setProperty('--edit-top',(viewport?.offsetTop||0)+'px');
    dialog.classList.toggle('keyboard-open',window.innerHeight-h>120);
    const active=document.activeElement;
    if(content.contains(active)&&active.matches('input,textarea,select')){
      const a=active.getBoundingClientRect(),c=content.getBoundingClientRect();
      if(a.bottom>c.bottom-12)content.scrollTop+=a.bottom-c.bottom+12;
      else if(a.top<c.top+8)content.scrollTop-=c.top+8-a.top;
    }
  }
  viewport?.addEventListener('resize',fitEditor);
  viewport?.addEventListener('scroll',fitEditor);
  window.addEventListener('resize',fitEditor);
  content.addEventListener('focusin',()=>{requestAnimationFrame(fitEditor);setTimeout(fitEditor,350);});
  content.addEventListener('focusout',()=>setTimeout(fitEditor,350));
  document.body.append(dialog);
  const api = {
    slot:null, report:null,
    open(slot,report,label) {
      api.slot = slot; api.report = report;
      title.textContent = label;
      api.sync(true);
      fillHistory();
      if (!dialog.open) dialog.showModal();
      fitEditor();
    },
    sync(all=false) {
      const slot = api.slot;
      if (!slot) return;
      const state = stateOf(slot);
      for (const key of ['date','company','place','description','activity','discipline','progress','serviceProgress']) {
        if (all || document.activeElement !== inputs[key]) inputs[key].value = slot[key] ?? (key === 'date' ? iso(new Date()) : '');
      }
      preview.hidden = !slot.image;
      if (slot.image) {if(preview.getAttribute('src')!==slot.image.url)preview.src = slot.image.url;} else preview.removeAttribute('src');
      status.textContent = state.message;
      status.hidden = !state.message;
      read.hidden = remove.hidden = !slot.image;
      original.hidden = !slot.image;
      read.disabled = state.reading;
      copy.hidden = !(state.text || slot.image?.stampText || slot.image?.stampDescription);
      change.textContent = slot.image ? 'Trocar foto' : 'Escolher foto';
    }
  };
  close.onclick = () => {flush(api.report);dialog.close();};
  dialog.addEventListener('close',() => { if(api.slot){cellUpdaters.get(api.slot)?.();formUpdater();flush(api.report);} api.slot = null; });
  dialog.addEventListener('click',event => { if (event.target === dialog) dialog.close(); });
  change.onclick = () => askPhoto(api.slot,api.report,title.textContent);
  camera.onclick = () => askPhoto(api.slot,api.report,title.textContent,true);
  read.onclick = () => {
    const slot = api.slot;
    if (!slot?.image) return;
    const task = readStamp(slot,api.report,slot.image,stateOf(slot).version,true).finally(() => pending.delete(task));
    pending.add(task);
  };
  copy.onclick = () => {
    const slot=api.slot;if(!slot?.image)return;
    const state=stateOf(slot);
    const raw=state.text||slot.image.stampText||'';
    const value=slot.image.stampDescription||raw.split(/\r?\n/).map(x=>x.trim()).filter(x=>x&&!/^(GPS|latitude|longitude)\b/i.test(x)&&! /\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|\d{1,2}:\d{2}/.test(x)&&x.toLowerCase()!==(slot.company||'').trim().toLowerCase()).join('\n');
    if(!value.trim()){state.message='Nenhuma descrição identificada no carimbo. Use Ler carimbo.';api.sync();return;}
    const previous=slot.description||'';
    const next=value.trim();
    userChange(slot,api.report,'description',next);
    inputs.description.value=next;
    state.message='Texto do carimbo inserido na descrição.';
    api.sync(true);
  };
  remove.onclick = () => removePhoto(api.slot,api.report);
  return api;
})();

// ---- Página do relatório na tela, no mesmo desenho do Word ----
function pageHeader() {
  const head = create('div');
  head.className = 'lp-head';
  const logo = create('div');
  logo.className = 'lp-logo';
  logo.append(create('b','BRAVA'),create('small','energia'));
  const title = create('div','REGISTRO DE EVIDÊNCIA');
  title.className = 'lp-title';
  const code = create('div');
  code.className = 'lp-code';
  code.append(create('span','FORM-CORP-SMS-030'),create('span','GS2 – USO INTERNO'),create('span','Rev.: 00'));
  head.append(logo,title,code);
  return head;
}
function formBlock(report) {
  const wrap = create('button');
  wrap.type = 'button';
  wrap.className = 'lp-form';
  wrap.setAttribute('aria-label','Editar cabeçalho do relatório');
  wrap.onclick = () => { $('header').open = true; $('header').scrollIntoView({block:'start',behavior:'smooth'}); };
  const update = () => {
    const d = report.details;
    const cell = (text,cls) => { const el = create('span',text); if (cls) el.className = cls; return el; };
    wrap.replaceChildren(create('b','FORMULÁRIO'),Object.assign(create('div'),{className:'lp-table'}));
    wrap.lastChild.append(
      cell('Gerência:','l'),cell(d.department,'v'),cell('Origem da Ação:','l'),cell(d.origin,'v'),
      cell('Código de Referência da Ação:','l'),cell(d.reference,'v'),cell('Tipo da ação:','l'),cell(d.type,'v'),
      cell('Responsável da ação:','l'),cell(d.owner || 'Toque para preencher','v'+(d.owner ? '' : ' empty')),cell('Data:','l'),cell(fmt(d.reportDate),'v'),
      cell('Tipo de Evidência:','l'),cell('( X ) '+(d.evidence || 'Foto / Imagem'),'span3'),
      cell('Descrição da ação: '+(d.summary || ''),'span2'),cell('Período: de '+period(report.start),'span2'));
  };
  const chart=create('div');chart.className='lp-project-chart';const refresh=()=>{const data=projectProgress(report);chart.hidden=false;chart.replaceChildren(create('b','RESUMO FÍSICO — DISCIPLINAS INFORMADAS'));if(!data.length)chart.append(create('p','Nenhuma atividade registrada.'));for(const item of [{name:'AVANÇO GERAL DOS PROJETOS',heading:true},...data.filter(x=>x.summary),{name:'AVANÇO POR DISCIPLINA',heading:true},...data.filter(x=>!x.summary)]){if(item.heading){const h=create('h3',item.name);h.style.cssText='background:#190A60;color:#fff;padding:8px;border-radius:5px;margin:8px 0';chart.append(h);continue;}const row=create('section');row.className='lp-summary-item';const head=create('div');head.append(create('b',item.name),create('b',item.value===null?'Não informado':item.value+'%'));row.append(head);if(item.value!==null){const track=create('span');track.className='lp-progress-track';const fill=create('span');fill.className='lp-progress-fill';fill.style.width=item.value+'%';track.append(fill);row.append(track);}row.append(create('small',item.count+' registros fotográficos'));chart.append(row);}const totals=create('section');totals.className='lp-summary-totals';for(const [n,v] of [['Projetos',data.filter(p=>p.summary).length],['Fotografias',report.pages.flat().filter(s=>s.image).length],['Concluídas',data.filter(s=>s.summary&&s.value===100).length]]){const c=create('span');c.append(create('b',String(v)),create('small',n));totals.append(c);}chart.append(totals);};formUpdater=()=>{update();refresh();};
  update();
  refresh();const group=create('div');group.append(wrap,chart);return group;
}
function liveCell(slot,index,pageIndex,report) {
  const label = 'Foto '+(index+1)+' · Página '+(pageIndex+2);
  const cell = create('div');
  cell.className = 'lp-cell';
  const meta = create('button');
  meta.type = 'button';
  meta.className = 'lp-meta';
  const band = create('button');
  band.type = 'button';
  band.className = 'lp-band';
  const photo = create('button');
  photo.type = 'button';
  photo.className = 'lp-photo';
  photo.setAttribute('aria-label','Adicionar ou editar '+label);
  const img = create('img');
  img.alt = label;
  const prompt = create('span');
  prompt.className = 'lp-prompt';
  prompt.append(create('b','+'),create('span','Toque para a foto'));
  const badge = create('span');
  badge.className = 'lp-badge';
  photo.append(img,prompt,badge);
  const desc = create('button');
  desc.type = 'button';
  desc.className = 'lp-desc';
  const spare = create('div');
  spare.className = 'lp-spare';
  const edit = () => sheet.open(slot,report,label);
  meta.onclick = band.onclick = desc.onclick = edit;
  photo.onclick = () => slot.image ? edit() : askPhoto(slot,report,label);
  const update = () => {
    const state = stateOf(slot);
    const day = create('span');
    day.className = 'hl';
    day.append(create('b','Dia '),document.createTextNode(fmt(slot.date) || '—'));
    const company = create('span');
    company.append('Empresa: ',create('b',slot.company || '—'));
    meta.replaceChildren(day,company);
    const location = create('span','Local: '+(slot.place || '')); location.className='lp-location';
    band.replaceChildren(location);
    if(slot.activity?.trim()){const title=create('span','Projeto: '+slot.activity+(slot.discipline?' · '+slot.discipline:''));title.className='lp-activity';band.append(title);}
    if(slot.progress!==undefined && slot.progress!==null && slot.progress!=='' && Number.isFinite(Number(slot.progress))){
      const p=Math.max(0,Math.min(100,Number(slot.progress)));
      const row=create('span');row.className='lp-progress';
      const label=create('b','Avanço '+p+'%');
      const track=create('span');track.className='lp-progress-track';
      const fill=create('span');fill.className='lp-progress-fill';fill.style.width=p+'%';
      track.append(fill);row.append(label,track);band.append(row);
    }
    img.hidden = !slot.image;
    prompt.hidden = Boolean(slot.image);
    if (slot.image) { if (img.src !== slot.image.url) img.src = slot.image.url; } else img.removeAttribute('src');
    badge.textContent = state.reading ? 'Lendo carimbo…' : '';
    badge.hidden = !state.reading;
    desc.textContent = slot.description || '';
    desc.classList.toggle('empty',!slot.description?.trim());
    if (!slot.description?.trim()) desc.textContent = slot.image ? 'Toque para descrever' : '';if(slot.serviceProgress!=null&&slot.serviceProgress!==''){const row=create('span');row.className='lp-service';const track=create('span');track.className='lp-progress-track';const fill=create('span');fill.className='lp-progress-fill';fill.style.width=Number(slot.serviceProgress)+'%';track.append(fill);row.append(create('b','Serviço '+slot.serviceProgress+'%'),track);desc.append(row);}
  };
  cellUpdaters.set(slot,update);
  update();
  cell.append(meta,band,photo,desc,spare);
  return cell;
}
function livePage(page,pageIndex,report) {
  const sheetEl = create('article');
  sheetEl.className = 'live-page';
  sheetEl.append(pageHeader());
  if(pageIndex>=0){const first=page.find(s=>s.activity||s.discipline);if(first){const h=create('div',(first.activity||'Projeto não identificado')+' · '+(first.discipline||'Sem disciplina'));h.style.cssText='background:#190A60;color:#CEFF00;padding:8px;text-align:center;font-weight:bold;border-radius:5px;margin:8px 0';sheetEl.append(h);}}
  if (pageIndex === -1) sheetEl.append(formBlock(report));
  const frame = create('div');
  frame.className = 'lp-frame';
  for (const row of (pageIndex===-1?[]:[0,1])) {
    const line = create('div');
    line.className = 'lp-row';
    line.append(liveCell(page[row*2],row*2,pageIndex,report),liveCell(page[row*2+1],row*2+1,pageIndex,report));
    frame.append(line);
  }
  const foot = create('div');
  foot.className = 'lp-foot';
  foot.append(create('b','BRAVA ENERGIA'),create('b','Pág. '+(pageIndex+2)+' de '+(report.pages.length+1)));
  const note = create('div','DOCUMENTOS IMPRESSOS SÃO CONSIDERADOS CÓPIAS NÃO CONTROLADAS');
  note.className = 'lp-note';
  if(pageIndex!==-1)sheetEl.append(frame);sheetEl.append(foot,note);
  return sheetEl;
}
function renderEditor() {
  const report = current;
  report.pages=groupedPages(report,true);
  $('ownerSummary').textContent = report.details.owner?.trim() ? ' · '+report.details.owner.trim() : '';
  if (!report.details.owner?.trim()) $('header').open = true;
  $('fields').replaceChildren(...fields.map(([key,label]) => editField(label,report.details[key],key === 'reportDate' ? 'date' : 'text',value => {
    report.details[key] = value;
    if (key !== 'reportDate') {
      headerDefaults[key] = value;
      try { localStorage.setItem(headerKey, JSON.stringify(headerDefaults)); } catch {}
    }
    $('ownerSummary').textContent = report.details.owner?.trim() ? ' · '+report.details.owner.trim() : '';
    persist(report,true);
    clearTimeout(editRefreshTimer);editRefreshTimer=setTimeout(()=>{if(current===report)formUpdater();},250);
  })));
  $('pages').replaceChildren(livePage(null,-1,report),...report.pages.map((page,index) => livePage(page,index,report)));
}
$('date').onchange = () => { if (eligible && $('date').value) openWeek($('date').value); };
$('weeks').onchange = () => { if (eligible) openWeek($('weeks').value); };
const projectPanel=create('section');projectPanel.className='panel';
const projectTitle=create('input');projectTitle.placeholder='Título do projeto';projectTitle.setAttribute('aria-label','Título do projeto');
const projectNames=create('datalist');projectNames.id='project-names';projectTitle.setAttribute('list',projectNames.id);
const projectDisc=create('select');for(const d of ['Elétrica','Instrumentação','Civil','Mecânica','Automação','Outra'])projectDisc.append(new Option(d,d));
const projectPct=create('input');Object.assign(projectPct,{type:'number',min:'0',max:'100',placeholder:'Avanço da disciplina (%)'});
const projectAdd=create('button','Inserir projeto / adicionar duas fotos');projectAdd.type='button';
projectPanel.append(create('h2','Projetos e disciplinas'),projectTitle,projectNames,projectDisc,projectPct,projectAdd);
$('pages').before(projectPanel);
function refreshProjectNames(){projectNames.replaceChildren(...[...new Set([...reports.values(),current].filter(Boolean).flatMap(r=>r.pages.flat().map(s=>s.activity).filter(Boolean)))].map(n=>new Option(n,n)));}
function recoverProjectPct(){const name=projectTitle.value.trim().toLocaleLowerCase('pt-BR');const rows=[current,...[...reports.values()].filter(r=>r!==current&&r.start<current.start).sort((a,b)=>b.start.localeCompare(a.start))].flatMap(r=>r.pages.flat().slice().reverse());const old=rows.find(s=>s.activity?.trim().toLocaleLowerCase('pt-BR')===name&&s.discipline===projectDisc.value&&String(s.progress??'')!=='');projectPct.value=old?.progress??'';}
projectTitle.onfocus=refreshProjectNames;projectTitle.onchange=projectDisc.onchange=recoverProjectPct;
projectAdd.onclick=()=>{if(!eligible)return;const name=projectTitle.value.trim();if(!name){projectTitle.focus();return;}if(!projectPct.validity.valid)return;const discipline=projectDisc.value;const pct=projectPct.value;const free=s=>!s.image&&!['date','company','place','description','activity','progress','serviceProgress'].some(k=>String(s[k]??'').trim());let pair=null;for(const page of current.pages){for(const i of [0,2])if(!pair&&free(page[i])&&free(page[i+1]))pair=[page[i],page[i+1]];}if(!pair){const page=emptyPage();current.pages.push(page);pair=page.slice(0,2);}const stamp=Date.now();for(const slot of pair)Object.assign(slot,{activity:name,discipline,progress:pct,progressUpdated:stamp});for(const slot of current.pages.flat())if(slot.activity===name&&slot.discipline===discipline){slot.progress=pct;slot.progressUpdated=stamp;}persist(current);renderEditor();refreshProjectNames();};
$('add').onclick = () => {
  if (!eligible) return;
  current.pages.push(emptyPage());
  persist(current);
  renderEditor();
  $('pages').lastElementChild.scrollIntoView({block:'start',behavior:'smooth'});
};
$('view').onclick = async () => {
  if (!eligible) return;
  $('view').disabled = true;
  try {
    await Promise.all(pending);
    flushAll();
    const report = structuredClone(current);
    report.pages=groupedPages(report);
    while (report.pages.length > 1 && report.pages.at(-1).every(slot =>
      !slot.image && ![slot.date,slot.company,slot.place,slot.description,slot.activity,slot.progress,slot.serviceProgress].some(value => String(value ?? '').trim()))) {
      report.pages.pop();
    }
    const name = 'Relatorio-Semanal-'+report.start;
    sheets = await renderSheets(report, fields, period(report.start), fmt);
    const pageImages = sheets.map(sheet => sheet.toDataURL('image/png'));
    pdfFile = await makePDF(sheets,name);
    wordFile = null;
    fixedWordFile = null;
    try {
      wordFile = await makeEditableWord(report,period(report.start),fmt,name+'-Editavel');

    } catch (error) {
      $('exportStatus').textContent = 'Word indisponível: '+error.message;
    }
    $('report').replaceChildren(...pageImages.map((image,index) => {
      const page = create('article');
      page.className = 'sheet';
      const img = create('img');
      img.alt = 'Página '+(index+1)+' do registro semanal';
      img.src = image;
      page.append(img);
      return page;
    }));
    if(wordFile)$('exportStatus').textContent = '';
    $('shareWord').disabled=!wordFile;
    $('editor').hidden = true;
    $('preview').hidden = false;
    scrollTo(0,0);
  } catch (error) {
    setStatus('Erro ao gerar o relatório: '+error.message);
  } finally {
    $('view').disabled = false;
  }
};
$('back').onclick = () => { $('preview').hidden = true; $('editor').hidden = false; };

async function savePhoto(photo){
  const raw=atob(photo.url.split(',')[1]);const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));const file=new File([bytes],'BRAVA-'+Date.now()+'.jpg',{type:'image/jpeg'});
  if(navigator.canShare?.({files:[file]})){try{await navigator.share({files:[file]});return;}catch(e){if(e.name==='AbortError')return;}}
  download(file);
}
function download(file) {
  const link = create('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.append(link);
  link.click();
  setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); },30000);
}
async function share(file) {
  if (navigator.canShare?.({files:[file]})) {
    try { await navigator.share({files:[file],title:file.name}); return; }
    catch (error) { if (error.name === 'AbortError') return; }
  }
  download(file);
  $('exportStatus').textContent = 'Arquivo baixado para compartilhar pelo gerenciador de arquivos.';
}

$('shareWord').onclick = () => share(wordFile);

$('sharePdf').onclick = () => share(pdfFile);
const backupActions=create('div');backupActions.className='actions';
const saveBackup=create('button','Salvar relatório');
const openBackup=create('button','Abrir relatório');
const backupInput=create('input');backupInput.type='file';backupInput.accept='.brava,.json,application/json';backupInput.hidden=true;
backupActions.append(saveBackup,openBackup,backupInput);
$('editor').querySelector('.panel').append(backupActions);
saveBackup.onclick=async()=>{
  if(!eligible)return;
  try{
    await Promise.all(pending);flushAll();
    const snapshot=structuredClone(current);
    for(const slot of snapshot.pages.flat()){if(slot.image?.original instanceof Blob){const blob=slot.image.original;slot.image.original={backupBlob:true,type:blob.type,bytes:Array.from(new Uint8Array(await blob.arrayBuffer()))};}}
    const payload=JSON.stringify({format:'brava-report',version:1,report:snapshot});
    const file=new File([payload],'BRAVA-'+current.start+'.brava.json',{type:'application/json'});
    await share(file);
    setStatus('Cópia do relatório preparada. Guarde o arquivo em local seguro.');
  }catch(e){setStatus('Falha ao exportar relatório: '+e.message);}
};
openBackup.onclick=()=>backupInput.click();
backupInput.onchange=async()=>{
  const file=backupInput.files[0];backupInput.value='';if(!file||!eligible)return;
  try{
    const data=JSON.parse(await file.text());const report=data.report;
    if(data.format!=='brava-report'||data.version!==1||!report||!/^\d{4}-\d{2}-\d{2}$/.test(report.start)||!report.details||!Array.isArray(report.pages)||!report.pages.length||!report.pages.every(p=>Array.isArray(p)&&p.length===4&&p.every(s=>s&&typeof s==='object'&&(!s.image||typeof s.image.url==='string'&&s.image.url.startsWith('data:image/')))))throw Error('Arquivo de relatório inválido');
    for(const slot of report.pages.flat()){const original=slot.image?.original;if(original?.backupBlob){if(!Array.isArray(original.bytes))throw Error('Foto original inválida');slot.image.original=new Blob([Uint8Array.from(original.bytes)],{type:original.type||'image/png'});}}
    if(reports.has(report.start)&&!confirm('Já existe um relatório desta semana. Deseja substituí-lo? Salve uma cópia do existente antes de confirmar.'))return;
    await Promise.all(pending);flushAll();
    const tx=db.transaction('reports','readwrite');
    const done=new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=tx.onerror=()=>reject(tx.error||Error('Falha no armazenamento'));});
    tx.objectStore('reports').put(report);await done;
    reports.set(report.start,report);openWeek(report.start);setStatus('Relatório importado com sucesso.');
  }catch(e){setStatus('Não foi possível abrir o relatório: '+e.message);}
};
try {
  const req = indexedDB.open('rl-registro-semanal',1);
  req.onupgradeneeded = () => req.result.createObjectStore('reports',{keyPath:'start'});
  db = await requestResult(req);
  for (const record of await requestResult(db.transaction('reports').objectStore('reports').getAll())) reports.set(record.start,record);
  eligible = true;
  openWeek(iso(new Date()));
  setStatus('Registros e fotos ficam neste dispositivo.');
} catch {
  setStatus('Armazenamento local indisponível neste navegador.');
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).catch(() => {});
