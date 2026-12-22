const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDefinition,validateAnswers,formForService,saveSubmission,sanitizePhotos } = require('../server/services/bookingIntake');
const { migrateBookingIntake } = require('../server/db/bookingIntake');

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const answerList = [
    {id:id(1),label:'Describe the damage',type:'long',required:true},
    {id:id(2),label:'Area',type:'single',required:true,options:['Kitchen','Garage']},
    {id:id(3),label:'Affected items',type:'multiple',options:['Door','Floor']},
    {id:id(4),label:'Urgent?',type:'yesno'},
    {id:id(5),label:'Photo evidence',type:'photos'}
];
const form = normalizeDefinition({title:'Repair intake',enabled:true,fields:answerList});
function input(answers={}){return {version:form.version,answers:{[id(1)]:'Broken door',[id(2)]:'Kitchen',...answers}};}

test('form builder validates schema, distinct options, field counts and version',()=>{
    assert.equal(form.fields.length,5);
    assert.throws(()=>normalizeDefinition({enabled:true,fields:[]}),/Add a question/);
    assert.throws(()=>normalizeDefinition({fields:[{label:'X',type:'html'}]}),/supported/);
    assert.throws(()=>normalizeDefinition({fields:[{label:'X',type:'single',options:['A','A']}]}),/distinct/);
    assert.throws(()=>normalizeDefinition({fields:[answerList[0],answerList[0]]}),/unique/);
    assert.notEqual(normalizeDefinition(form).version,form.version);
});

test('only the published schema and allowed values are accepted; assisted entries can defer',()=>{
    assert.throws(()=>validateAnswers(form,null),/changed/);
    assert.throws(()=>validateAnswers(form,{...input(),version:id(99)}),/changed/);
    assert.throws(()=>validateAnswers(form,input({[id(1)]:' '})),/Describe/);
    assert.throws(()=>validateAnswers(form,input({[id(2)]:'Unauthorized choice'})),/Area/);
    assert.throws(()=>validateAnswers(form,input({[id(33)]:'extra'})),/Unexpected/);
    assert.throws(()=>validateAnswers(form,input({[id(3)]:['Door','Door']})),/Affected/);
    assert.throws(()=>validateAnswers(form,input({[id(4)]:false})),/Urgent/);
    assert.equal(validateAnswers(form,null,true),null);
    assert.equal(validateAnswers(null,null),null);
    assert.throws(()=>validateAnswers(null,input()),/changed/);
    const result=validateAnswers(form,input({[id(3)]:['Floor'],[id(4)]:'No'}));
    assert.equal(result.snapshot.title,'Repair intake');
    assert.equal(result.snapshot.answers[0].value,'Broken door');
    assert.deepEqual(result.snapshot.answers[2].value,['Floor']);
    assert.equal(result.snapshot.answers[4].value,null);
});

test('attachments reject unexpected formats, malformed base64 and oversized files',()=>{
    for(const data of ['https://example.com/img.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,aa','data:image/png;base64,'+'a'.repeat(3000000)]){
        assert.throws(()=>validateAnswers(form,input({[id(5)]:[{name:'photo',data}]})));
    }
    assert.throws(()=>validateAnswers(form,input({[id(5)]:Array(4).fill({data:'data:image/png;base64,AAAA'})})));
});

test('default inheritance, private submission storage, snapshots, and cascade deletion work in Postgres',async t=>{
    const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();t.after(()=>db.close());
    const tenant=id(10),other=id(20),booking=id(30),service=id(40);
    await db.exec('CREATE TABLE tenants(id UUID PRIMARY KEY); CREATE TABLE bookings(id UUID PRIMARY KEY);');
    await migrateBookingIntake(db);await migrateBookingIntake(db);
    await db.query('INSERT INTO tenants VALUES($1),($2)',[tenant,other]);await db.query('INSERT INTO bookings VALUES($1)',[booking]);
    await db.query('INSERT INTO booking_intake_forms(tenant_id,scope,definition) VALUES($1,$2,$3),($4,$2,$3)',[tenant,'all',JSON.stringify(form),other]);
    assert.equal((await formForService(db.query.bind(db),tenant,service)).version,form.version);
    const disabled=normalizeDefinition({...form,enabled:false});
    await db.query('INSERT INTO booking_intake_forms(tenant_id,scope,definition) VALUES($1,$2,$3)',[tenant,service,JSON.stringify(disabled)]);
    assert.equal(await formForService(db.query.bind(db),tenant,service),null);
    assert.equal((await formForService(db.query.bind(db),other,service)).version,form.version);
    const sharp=require('sharp');
    const jpeg=await sharp({create:{width:8,height:8,channels:3,background:'red'}}).jpeg().toBuffer();
    const data='data:image/jpeg;base64,'+jpeg.toString('base64');
    const validated=validateAnswers(form,input({[id(5)]:[{name:'damage.jpg',data}]}));
    assert.equal(JSON.stringify(validated.snapshot).includes('base64'),false);
    await assert.rejects(sanitizePhotos([{format:'png',bytes:jpeg}]),/valid/);
    await saveSubmission(db,tenant,booking,validated);
    const {rows:[stored]}=await db.query('SELECT submission FROM booking_intake_submissions WHERE booking_id=$1 AND tenant_id=$2',[booking,tenant]);
    assert.equal(stored.submission.answers[0].label,'Describe the damage');
    assert.equal((await db.query('SELECT id FROM booking_intake_photos WHERE booking_id=$1 AND tenant_id=$2',[booking,other])).rows.length,0);
    assert.equal((await db.query('SELECT id FROM booking_intake_photos WHERE booking_id=$1 AND tenant_id=$2',[booking,tenant])).rows.length,1);
    await db.query('DELETE FROM bookings WHERE id=$1',[booking]);
    assert.equal((await db.query('SELECT * FROM booking_intake_submissions')).rows.length,0);
    assert.equal((await db.query('SELECT * FROM booking_intake_photos')).rows.length,0);
});
