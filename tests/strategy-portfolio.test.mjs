import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {login,startTestServer} from "./account-fixtures.mjs";

test("portfolio requires a measurable KR, preserves strategy permissions and optimizes linked work with synergy",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"strategy-portfolio-"));
  const app=await startTestServer(dir,join(dir,"cycle.sqlite"),false);
  try {
    const gm=await login(app,"ceasar"), commercial=await login(app,"omar.sales"), finance=await login(app,"laith.fin");
    const post=async(cookie,data,expected=200)=>{
      const response=await fetch(app.base+"/api/v1/strategy",{method:"POST",
        headers:{...app.clientHeaders,Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify(data)});
      const body=await response.json();
      assert.equal(response.status,expected,body.error);
      return body;
    };
    const primary={id:randomUUID(),kind:"kr",title:"موعد التسليم",baseline:80,target:95,direction:"increase",
      departments:["logistics","warehouse"],source:{mode:"manual",unit:"٪",actual:90,day:"2025-01-16",reference:"قياس الموعد"}};
    const secondary={...primary,id:randomUUID(),title:"رضا العميل"};
    const kpi={...primary,id:randomUUID(),kind:"kpi"};
    const document={vision:"توزيع مستدام",mission:"خدمة أدق",objectives:[{id:randomUUID(),title:"تحسين التوزيع",owner:"العمليات",
      start:"2025-01-01",end:"2025-01-31",metrics:[primary,secondary,kpi]}]};
    await post(gm,{version:0,document});
    const make=(title,fields={})=>({id:randomUUID(),title,kind:"project",resultId:primary.id,mechanism:"تقليل زمن التسليم الميداني",
      department:"logistics",market:"البصرة",budget:40,hours:4,status:"candidate",estimate:2,estimateSource:"دراسة التشغيل",
      secondary:null,observation:null,...fields});
    const route=make("تحسين المسارات",{secondary:{resultId:secondary.id,impact:1}});
    const tracking=make("تتبع الشحنات",{secondary:{resultId:secondary.id,impact:2}});
    const alternative=make("توسيع الأسطول",{budget:64,hours:6,estimate:5,secondary:{resultId:secondary.id,impact:0.5}});
    const active=make("عمل بدأ",{status:"active",budget:20,estimate:100});
    const missing=make("قيد الدراسة",{estimate:null});
    const portfolio={work:[route,tracking,alternative,active,missing],
      synergies:[{first:route.id,second:tracking.id,impact:3,reference:"تجربة تشغيل مزدوجة"}]};
    const save=(cookie,portfolio,code=200,version=1)=>post(cookie,{action:"portfolio",version,portfolio},code);
    await save(finance,portfolio,403);
    await save(commercial,{work:[{...route,resultId:kpi.id}],synergies:[]},422);
    await save(commercial,{work:[{...route,mechanism:""}],synergies:[]},422);
    await save(commercial,{...portfolio,synergies:[...portfolio.synergies,{...portfolio.synergies[0],first:tracking.id,second:route.id}]},422);
    const saved=await save(commercial,portfolio);
    assert.equal(saved.version,2);
    assert.equal(saved.editable,false);
    assert.equal(saved.editablePortfolio,true);
    assert.equal(saved.document.objectives[0].metrics[0].departments.length,2);
    assert.equal(saved.objectives[0].metrics[0].reading.actual,90);
    await save(gm,portfolio,409,1);
    await post(gm,{version:2,document:{...document,objectives:[]}},422);
    const revise={...document,mission:"خدمة أكثر دقة"};
    const revised=await post(gm,{version:2,document:revise});
    assert.equal(revised.document.portfolio.work.length,5);
    const solve=(overrides={})=>post(finance,{action:"allocate",resultId:primary.id,secondaryId:secondary.id,budget:80,hours:8,cut:20,...overrides});
    const plan=await solve();
    assert.deepEqual(plan.base.items.map(item=>item.id),[route.id,tracking.id]);
    assert.equal(plan.base.impact,7);
    assert.equal(plan.base.synergy,3);
    assert.equal(plan.base.secondaryImpact,3);
    assert.equal(plan.reduced.limit,64);
    // خمسة مرشحين: الحل الدقيق، والواجهة تعرض الحد الذي ينتقل بعده إلى التقريبي.
    assert.equal(plan.method,"exact");
    assert.equal(plan.candidateLimit,100);
    assert.deepEqual(plan.reduced.items.map(item=>item.id),[alternative.id]);
    assert.equal(plan.reduced.secondaryImpact,0.5);
    assert.equal(plan.missingEstimates,1);
    const constrained=await solve({hours:4,cut:100});
    assert.equal(constrained.base.items.length,1);
    assert.equal(constrained.reduced.items.length,0);
    await post(finance,{action:"allocate",resultId:kpi.id,secondaryId:null,budget:80,hours:8,cut:0},422);
    // A portfolio past the old 16-candidate ceiling is solved deterministically;
    // with equal costs the best 18 of 20 known estimates must win.
    const many=Array.from({length:20},(_,index)=>({...make("عمل موسّع "+(index+1)),budget:1,hours:1,estimate:100-index}));
    await save(gm,{work:many,synergies:[]},200,3);
    const scaled=await solve({secondaryId:null,budget:18,hours:20,cut:0});
    assert.equal(scaled.method,"heuristic");
    assert.equal(scaled.candidateLimit,100);
    assert.equal(scaled.base.items.length,18);
    assert.equal(scaled.base.budget,18);
    assert.equal(scaled.base.impact,1647);
    assert.deepEqual(scaled.base.items.map(item=>item.id).sort(),many.slice(0,18).map(item=>item.id).sort());
    const replay=await solve({secondaryId:null,budget:18,hours:20,cut:0});
    assert.deepEqual(replay.base.items.map(item=>item.id),scaled.base.items.map(item=>item.id));
    const pair=[
      make("اعتماد مسارات جديدة",{budget:40,hours:4,estimate:-10}),
      make("تجهيز مسارات الإمداد",{budget:40,hours:4,estimate:-10}),
    ];
    const padding=Array.from({length:15},(_,index)=>make("مرشح بلا أثر "+index,{budget:1,hours:1,estimate:0}));
    const synergies=[{first:pair[0].id,second:pair[1].id,impact:100,reference:"أثر الجمع بين المشروعين"}];
    await save(gm,{work:[...pair,...padding.slice(0,14)],synergies},200,4);
    const atThreshold=await solve({cut:0});
    assert.equal(atThreshold.method,"exact");
    assert.equal(atThreshold.base.impact,80);
    await save(gm,{work:[...pair,...padding],synergies},200,5);
    const pastThreshold=await solve({cut:20});
    assert.equal(pastThreshold.method,"heuristic");
    assert.deepEqual(pastThreshold.base.items.map(item=>item.id),pair.map(item=>item.id));
    assert.equal(pastThreshold.base.impact,80);
    assert.equal(pastThreshold.base.synergy,100);
    assert.equal(pastThreshold.base.budget,80);
    assert.equal(pastThreshold.base.hours,8);
    assert.equal(pastThreshold.reduced.limit,64);
    assert.deepEqual(pastThreshold.reduced.items,[]);
    const hourLimited=await solve({hours:7,cut:0});
    assert.deepEqual(hourLimited.base.items,[]);
    assert.equal(hourLimited.base.impact,0);
    const samePair=await solve({cut:0});
    assert.deepEqual(samePair.base.items.map(item=>item.id),pair.map(item=>item.id));
    assert.deepEqual(samePair.reduced.items.map(item=>item.id),pair.map(item=>item.id));

    const competing=[
      make("تحسين التحميل",{budget:40,hours:4,estimate:45}),
      make("تحسين التعبئة",{budget:40,hours:4,estimate:45}),
    ];
    await save(gm,{work:[...pair,...padding,...competing],synergies},200,6);
    const combined=await solve({cut:0});
    assert.equal(combined.base.impact,90);
    assert.deepEqual(new Set(combined.base.items.map(item=>item.id)),new Set(competing.map(item=>item.id)));
  }finally{await app.close();await rm(dir,{recursive:true,force:true});}
});
