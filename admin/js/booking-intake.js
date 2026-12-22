(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const types = {short:'Short answer',long:'Long answer',single:'Multiple choice (one)',multiple:'Checkboxes (many)',yesno:'Yes / No',number:'Number',date:'Date',photos:'Photo upload'};
    const choice = type => ['single','multiple'].includes(type);
    const field = (label='',type='short',required=false,options=[]) => ({id:crypto.randomUUID(),label,type,required,options,help:''});
    const blank = () => ({title:'Appointment details',description:'',fields:[],enabled:false});
    const presets = {
        repair: {title:'Tell us about the repair',description:'Help our team understand the issue before your visit.',fields:[field('What needs attention?','single',true,['Electrical','Plumbing','General maintenance','Other']),field('Describe the problem','long',true),field('How urgent is this?','single',true,['Routine','Within the week','As soon as possible']),field('Upload photos of the damage','photos')]},
        consult:{title:'Prepare for your consultation',description:'Share a little about what you want to accomplish.',fields:[field('What would you like help with?','long',true),field('Have you used a similar service before?','yesno'),field('Your preferred outcome','short',true)]},
        event:{title:'Event details',description:'Tell us about your event so we can prepare.',fields:[field('Event date','date',true),field('Expected guest count','number',true),field('Event type','single',true,['Wedding','Birthday','Corporate','Other']),field('Special requests','long'),field('Inspiration photos','photos')]}
    };
    let forms = new Map(), services=[], scope='all', draft=blank(), dirty=false, busy=false;
    const node=(tag,text,cls)=>{ const n=document.createElement(tag); if(text!=null)n.textContent=text; if(cls)n.className=cls; return n; };
    const button=(text,handler)=>{ const b=node('button',text,'btn btn-secondary btn-sm'); b.type='button'; b.addEventListener('click',handler);return b; };
    const label=(text,control)=>{ const l=node('label',text);l.append(control);return l; };
    function status(text,error=false){$('intakeStatus').textContent=text;$('intakeStatus').toggleAttribute('data-error',error);}
    function change(){dirty=true;$('intakeState').textContent='Unsaved changes';renderPreview();}
    function option(text,value){const o=node('option',text);o.value=value;return o;}
    function scopeName(id){return id==='all'?'All services':services.find(s=>s.id===id)?.name || 'Service';}
    function renderPreview(){
        const box=$('intakePreview');box.replaceChildren(node('h3',draft.title||'Appointment details'));
        if(draft.description)box.append(node('p',draft.description));
        if(!draft.fields.length)box.append(node('p','Add a question to see your form here.'));
        for(const f of draft.fields){
            const l=node('label',(f.label||'Untitled question')+(f.required?' *':''));
            if(f.help)l.append(node('small',f.help));
            if(choice(f.type)||f.type==='yesno'){
                for(const v of (f.type==='yesno'?['Yes','No']:f.options)){
                    const row=node('span',null,'intake-preview-choice');const input=node('input');input.type=f.type==='multiple'?'checkbox':'radio';input.disabled=true;row.append(input,node('span',v||'Choice'));l.append(row);
                }
            } else {
                const input=node(f.type==='long'?'textarea':'input');
                if(f.type!=='long')input.type=({short:'text',photos:'file',number:'number',date:'date'})[f.type]||'text';
                input.disabled=true;if(f.type==='photos')input.multiple=true;l.append(input);
                if(f.type==='photos')l.append(node('small','Up to 3 photos, JPG / PNG / WebP.'));
            }
            box.append(l);
        }
    }
    function fieldEditor(f,i){
        const card=node('div',null,'intake-field');
        const top=node('div',null,'intake-field-top');top.append(node('strong','Question '+(i+1)));
        const actions=node('div',null,'intake-field-actions');
        const move=delta=>{[draft.fields[i],draft.fields[i+delta]]=[draft.fields[i+delta],draft.fields[i]];change();renderFields();};
        const up=button('↑',()=>move(-1));up.disabled=i===0;up.setAttribute('aria-label','Move question up');
        const down=button('↓',()=>move(1));down.disabled=i===draft.fields.length-1;down.setAttribute('aria-label','Move question down');
        actions.append(up,down,button('Remove',()=>{draft.fields.splice(i,1);change();renderFields();}));top.append(actions);card.append(top);
        const q=node('input');q.value=f.label;q.maxLength=180;q.placeholder='What would you like to ask?';q.addEventListener('input',()=>{f.label=q.value;change();});
        card.append(label('Question',q));
        const grid=node('div',null,'intake-field-grid');const select=node('select');for(const [value,name] of Object.entries(types))select.append(option(name,value));
        select.value=f.type;select.addEventListener('change',()=>{f.type=select.value;if(choice(f.type)&&f.options.length<2)f.options=['Option 1','Option 2'];change();renderFields();});
        const required=node('input');required.type='checkbox';required.checked=f.required;required.addEventListener('change',()=>{f.required=required.checked;change();});
        const req=node('label','', 'intake-check');req.append(required,node('span','Required answer'));grid.append(label('Answer type',select),req);card.append(grid);
        if(choice(f.type)){
            const opts=node('textarea');opts.rows=3;opts.value=f.options.join('\n');opts.placeholder='One choice per line';opts.addEventListener('input',()=>{f.options=opts.value.split('\n');change();});card.append(label('Choices (one per line)',opts));
        }
        const help=node('input');help.value=f.help;help.maxLength=250;help.placeholder='Optional explanation';help.addEventListener('input',()=>{f.help=help.value;change();});card.append(label('Help text',help));return card;
    }
    function renderFields(){ $('intakeFields').replaceChildren(...draft.fields.map(fieldEditor));$('addQuestion').disabled=draft.fields.length>=20; }
    function selectScope(id){
        scope=id;const saved=forms.get(id);const inherited=id!=='all'&&!saved&&forms.get('all');
        draft=structuredClone(saved||inherited||blank());dirty=false;
        $('intakeTitle').value=draft.title;$('intakeDescription').value=draft.description;
        $('intakeState').textContent=saved?.enabled?'Published':inherited?.enabled?'Using default':'Disabled';
        $('inheritForm').hidden=id==='all'||!saved;
        $('intakeScopeHint').textContent=id==='all'?'Applies to all services unless a service has its own override.':saved?'This service has its own form settings.':'This service inherits the default form until you publish or disable an override.';
        $('intakeCopy').replaceChildren(option('Choose a saved form',''),...[...forms.keys()].filter(k=>k!==scope&&forms.get(k).fields.length).map(k=>option(scopeName(k),k)));
        renderFields();renderPreview();
    }
    function canDiscard(){return !dirty||window.confirm('Discard your unsaved form changes?');}
    function setBusy(value){busy=value;for(const id of ['publishForm','disableForm','inheritForm','intakeScope','intakeCopy'])$(id).disabled=value;}
    async function save(enabled){
        if(busy)return;
        if(enabled&&!draft.fields.length)return status('Add at least one question before publishing.',true);
        const fields=draft.fields.map(f=>({...f,options:f.options.map(o=>o.trim()).filter(Boolean)}));
        setBusy(true);try{
            const data=await apiFetch('/api/v1/booking-intake/forms/'+scope,{method:'PUT',body:{...draft,fields,enabled}});
            forms.set(scope,data.definition);selectScope(scope);status(enabled?'Published. Customers will see this form on new bookings.':'Saved disabled. Customers will not be prompted for this form.');showToast('Form saved.');
        }catch(err){status(err.message,true);}finally{setBusy(false);}
    }
    async function init(){
        if(!requireAuth())return;populateUserUI();
        if(getUser()?.role!=='tenant_admin')return status('Only business administrators can manage booking forms.',true);
        try {
            const data=await apiFetch('/api/v1/booking-intake/forms');
            if(data.restricted)return status('Medical booking pages collect appointment details only. Use the private patient workspace for medical information.',true);
            forms=new Map(data.forms.map(f=>[f.scope,f.definition]));services=data.services;
            $('intakeScope').replaceChildren(option('All services (default)','all'),...services.map(s=>option(s.name+(s.active?'':' (inactive)'),s.id)));
            $('intakeWorkspace').hidden=false;selectScope('all');status(''); 
        }catch(err){status(err.message,true);}
    }
    document.addEventListener('DOMContentLoaded',()=>{
        $('intakeScope').addEventListener('change',e=>{if(canDiscard())selectScope(e.target.value);else e.target.value=scope;});
        $('intakeCopy').addEventListener('change',e=>{if(e.target.value&&canDiscard()){draft=structuredClone(forms.get(e.target.value));$('intakeTitle').value=draft.title;$('intakeDescription').value=draft.description;change();renderFields();}e.target.value='';});
        $('intakeTitle').addEventListener('input',e=>{draft.title=e.target.value;change();});
        $('intakeDescription').addEventListener('input',e=>{draft.description=e.target.value;change();});
        $('addQuestion').addEventListener('click',()=>{if(draft.fields.length<20){draft.fields.push(field());change();renderFields();$('intakeFields').lastElementChild.querySelector('input').focus();}});
        for(const [id,key] of [['starterRepair','repair'],['starterConsult','consult'],['starterEvent','event']])$(id).addEventListener('click',()=>{
            if(draft.fields.length&&!window.confirm('Replace the questions in this draft with the starter form?'))return;
            draft={...structuredClone(presets[key]),enabled:false};$('intakeTitle').value=draft.title;$('intakeDescription').value=draft.description;change();renderFields();
        });
        $('publishForm').addEventListener('click',()=>save(true));$('disableForm').addEventListener('click',()=>save(false));
        $('inheritForm').addEventListener('click',async()=>{
            if(busy||!window.confirm('Remove this service override and use the default form? Past responses remain unchanged.'))return;
            setBusy(true);try{await apiFetch('/api/v1/booking-intake/forms/'+scope,{method:'DELETE'});forms.delete(scope);selectScope(scope);status('This service now uses the default form.');}catch(err){status(err.message,true);}finally{setBusy(false);}
        });
        window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
        init();
    });
})();
