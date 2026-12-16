const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const ts = require("typescript");
const { createInstrumenter } = require("istanbul-lib-instrument");
const { createCoverageMap } = require("istanbul-lib-coverage");
const { chromium } = require(process.env.MOSSWOOD_PLAYWRIGHT);
const instrumenter = createInstrumenter({esModules:false,parserPlugins:["typescript"],coverageGlobalScope:"globalThis",coverageGlobalScopeFunc:false});
const original = readFileSync("game.ts","utf8");
const instrumented = instrumenter.instrumentSync(original,"game.ts");
const zero = instrumenter.lastFileCoverage();
const emitted = ts.transpileModule(instrumented,{
  fileName:"game.ts",reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022}
});
assert.equal(emitted.diagnostics.filter(e=>e.category===ts.DiagnosticCategory.Error).length,0);
const pages = new Map([
  ["/",["text/html",readFileSync("index.html")]],
  ["/style.css",["text/css",readFileSync("style.css")]],
  ["/game.js",["text/javascript",emitted.outputText]]
]);
const server=createServer((req,res)=>{
  const file=pages.get(req.url);
  if(!file){res.writeHead(404).end();return;}
  res.writeHead(200,{"Content-Type":file[0],"Cache-Control":"no-store"}).end(file[1]);
});
const key="mosswood-field-club-v1";
const map=createCoverageMap({"game.ts":zero});
async function visible(page,s,yes=true) {await page.locator(s).waitFor({state:yes?"visible":"hidden"});}
async function capture(page) {
  const hit=await page.evaluate(()=>globalThis.__coverage__);
  assert.deepEqual(Object.keys(hit||{}),["game.ts"]);
  map.merge(hit);
}
async function saved(page) {return page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key);}
async function run(){
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({chromiumSandbox:process.env.COVERAGE_LOCAL_SANDBOX==="1"});
  async function scenario(name,fn){
    const page=await browser.newPage({viewport:{width:1280,height:800}});
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    try {
      await page.route("**/*",route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
      await fn(page);
      await capture(page);
      assert.deepEqual(errors,[]);
      console.log("PASS: "+name);
    } finally { await page.close(); }
  }
  try {
    await scenario("walking and reload, cancel reset, then start over",async page=>{
      await page.goto(origin);await visible(page,"#gameCanvas");
      await page.keyboard.press("ArrowRight");
      assert.equal((await saved(page)).x,12);
      await capture(page);
      await page.reload();
      await page.getByRole("button",{name:"Walk east"}).click();
      assert.equal((await saved(page)).x,13);
      page.once("dialog",d=>d.dismiss());
      await page.locator("#resetButton").click();
      assert.equal((await saved(page)).x,13);
      page.once("dialog",d=>d.accept());
      await page.locator("#resetButton").click();
      assert.deepEqual([(await saved(page)).x,(await saved(page)).y],[11,12]);
      assert.match(await page.locator("#toast").textContent(),/fresh journal/);
    });
    await scenario("resting heals an injured companion and replenishes spheres",async page=>{
      await page.addInitScript(({key})=>localStorage.setItem(key,JSON.stringify({
        x:4,y:11,facing:"left",active:0,balls:1,party:[{id:"pipkin",level:3,hp:2,xp:0}],caught:["pipkin"]
      })),{key});
      await page.goto(origin);
      await page.keyboard.press("e");
      const state=await saved(page);
      assert.equal(state.balls,5);assert.equal(state.party[0].hp,state.party[0].maxHp);
      assert.match(await page.locator("#journalText").textContent(),/healed up/);
      await page.keyboard.press("ArrowLeft");
      assert.equal((await saved(page)).x,4,"the hut blocks movement into its tile");
    });
    await scenario("land a new capture and persist the exact companion",async page=>{
      await page.addInitScript(({key})=>{
        localStorage.setItem(key,JSON.stringify({x:13,y:10,party:[{id:"pipkin",level:3,hp:25,xp:0}],balls:5,caught:["pipkin"]}));
        Math.random=()=>0;
      },{key});
      await page.goto(origin);
      await page.keyboard.press("ArrowRight");
      await visible(page,"#battleControls");
      await page.getByRole("button",{name:/offer a sphere/i}).click();
      await visible(page,"#battleControls",false);
      const state=await saved(page);
      assert.deepEqual(state.caught,["pipkin","mizulet"]);assert.equal(state.balls,4);
      assert.equal(state.party[1].id,"mizulet");
      assert.match(await page.locator("#journalText").textContent(),/Mizulet is in the field guide/);
    });
    async function encounter(page, {level=3,hp=25,xp=0,balls=5,throwRoll=0,known=false,extra=false}={}) {
      await page.addInitScript(({key,level,hp,xp,balls,throwRoll,known,extra})=>{
        const party=[{id:"pipkin",level,hp,xp}];
        if(extra) party.push({id:"cindot",level:3,hp:25,xp:0});
        const caught=known?["pipkin","mizulet","cindot","pebblit","zappip","bloomoth"]:party.map(p=>p.id);
        if (localStorage.getItem(key) === null) localStorage.setItem(key,JSON.stringify({x:13,y:10,party,balls,caught}));
        const stream=known?[0,0,0,throwRoll]:[0,0,0,0,throwRoll];
        Math.random=()=>stream.shift()??0;
      },{key,level,hp,xp,balls,throwRoll,known,extra});
      await page.goto(origin);
      await page.keyboard.press("ArrowRight");
      await visible(page,"#battleControls");
    }
    await scenario("a missed sphere spends one, permits a reply, and Escape leaves",async page=>{
      await encounter(page,{throwRoll:.99});
      await page.keyboard.press("2");
      await page.locator("#battlePromptText").getByText(/gentle bump/).waitFor();
      let state=await saved(page);
      assert.equal(state.balls,4);assert.equal(state.caught.length,1);
      assert.ok(state.party[0].hp<25);
      await page.keyboard.press("Escape");
      await visible(page,"#battleControls",false);
      assert.match(await page.locator("#journalText").textContent(),/waved and slipped back/);
    });
    await scenario("winning a wild battle levels up an experienced companion",async page=>{
      await encounter(page,{xp:20});
      for(let i=0;i<5&&await page.locator("#battleControls").isVisible();i++){
        await page.locator("#attackButton").click();
        await page.waitForFunction(()=>document.querySelector("#battleControls").hidden||!document.querySelector("#attackButton").disabled);
      }
      await visible(page,"#battleControls",false);
      assert.equal((await saved(page)).party[0].level,4);
      assert.match(await page.locator("#journalText").textContent(),/grew to level 4/);
    });
    await scenario("battle guards ignore walking and hut input; a win saves experience below level-up",async page=>{
      await encounter(page);
      const before=await saved(page);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("e");
      await visible(page,"#battleControls");
      assert.deepEqual(await saved(page),before,"battle ignored walking and hut controls");
      for(let i=0;i<5&&await page.locator("#battleControls").isVisible();i++){
        await page.keyboard.press("1");
        await page.waitForFunction(()=>document.querySelector("#battleControls").hidden||!document.querySelector("#attackButton").disabled);
      }
      await visible(page,"#battleControls",false);
      const after=await saved(page);
      assert.equal(after.party[0].level,before.party[0].level);
      assert.ok(after.party[0].xp>before.party[0].xp);
      assert.match(await page.locator("#journalText").textContent(),/earned a little trail experience/);
      await capture(page);
      await page.reload();
      assert.equal((await saved(page)).party[0].xp,after.party[0].xp);
    });
    await scenario("a missed sphere can trigger hut recovery",async page=>{
      await encounter(page,{hp:1,throwRoll:.99});
      await page.keyboard.press("2");
      await visible(page,"#battleControls",false);
      const state=await saved(page);
      assert.deepEqual([state.x,state.y,state.balls,state.party[0].hp],[4,11,5,14]);
      assert.match(await page.locator("#journalText").textContent(),/tired crew back to the hut/);
    });
    await scenario("an already known companion returns the sphere without a duplicate",async page=>{
      await encounter(page,{known:true,hp:5});
      await page.locator("#catchButton").click();
      await visible(page,"#battleControls",false);
      const state=await saved(page);
      assert.equal(state.balls,5);assert.equal(state.party.length,1);assert.equal(state.party[0].hp,8);
      assert.equal(state.caught.length,6);
      assert.match(await page.locator("#journalText").textContent(),/satchel sphere came back/);
    });
    await scenario("a healthy reserve steps in when the lead faints",async page=>{
      await encounter(page,{hp:1,throwRoll:.99,extra:true});
      await page.keyboard.press("2");
      await page.locator("#battlePromptText").getByText(/Cindot is ready/).waitFor();
      const state=await saved(page);
      assert.equal(state.active,1);assert.equal(state.party[0].hp,0);
      await visible(page,"#battleControls");
    });
    await scenario("a corrupt or obsolete crew is recovered before the next save",async page=>{
      await page.addInitScript(key=>localStorage.setItem(key,"{damaged"),key);
      await page.goto(origin);
      await page.keyboard.press("ArrowRight");
      assert.deepEqual((await saved(page)).caught,["pipkin"]);
      await capture(page);
      await page.addInitScript(key=>localStorage.setItem(key,JSON.stringify({party:[null,{id:"obsolete"}]})),key);
      await page.reload();
      await page.keyboard.press("ArrowRight");
      assert.deepEqual((await saved(page)).party.map(x=>x.id),["pipkin"]);
    });
    await scenario("blocked storage does not stop walking or reaching the hut",async page=>{
      await page.addInitScript(()=>{
        Storage.prototype.getItem=()=>{throw Error("unavailable");};
        Storage.prototype.setItem=()=>{throw Error("unavailable");};
      });
      await page.goto(origin);
      await page.keyboard.press("e");
      assert.match(await page.locator("#toast").textContent(),/hut is west/);
      await page.keyboard.press("ArrowRight");
      assert.equal(await page.locator("#coordinates").textContent(),"12, 12");
    });
    await scenario("changing lead on the trail and in battle uses the selected companion",async page=>{
      await encounter(page,{extra:true,balls:0});
      await page.keyboard.press("2");
      assert.equal((await saved(page)).balls,0);
      await page.locator("#partyList").getByRole("button",{name:/cindot/i}).click();
      await page.waitForFunction(()=>!document.querySelector("#runButton").disabled);
      assert.equal((await saved(page)).active,1);
      await page.locator("#runButton").click();
      await visible(page,"#battleControls",false);
      await page.locator("#partyList").getByRole("button",{name:/pipkin/i}).click();
      assert.equal((await saved(page)).active,0);
      assert.match(await page.locator("#journalText").textContent(),/happy to lead/);
    });
    await scenario("a partial old save receives defaults and a healthy reserve can take over",async page=>{
      await page.addInitScript(key=>localStorage.setItem(key,JSON.stringify({
        active:0,party:[{id:"pipkin"},{id:"cindot",level:3,hp:21}],balls:3
      })),key);
      await page.goto(origin);
      await page.locator("#partyList").getByRole("button",{name:/cindot/i}).click();
      const state=await saved(page);
      assert.deepEqual([state.x,state.y],[11,12]);
      assert.equal(state.active,1);
      assert.deepEqual(state.caught,["pipkin","cindot"]);
      assert.deepEqual([state.party[0].level,state.party[0].hp,state.party[0].xp],[1,0,0]);
      const announcement=await page.locator("#journalText").textContent();
      await page.locator("#partyList").getByRole("button",{name:/cindot/i}).click();
      assert.equal(await page.locator("#journalText").textContent(),announcement);
    });
    await scenario("a neutral attack ignores repeated actions while the response is pending",async page=>{
      await page.clock.install();
      await page.addInitScript(key=>{
        localStorage.setItem(key,JSON.stringify({x:13,y:10,active:0,balls:5,caught:["cindot","pipkin"],party:[{id:"cindot",level:2,hp:21}]}));
        Math.random=()=>0;
      },key);
      await page.goto(origin);
      await page.keyboard.press("ArrowRight");
      await visible(page,"#battleControls");
      await page.keyboard.press("1");
      assert.match(await page.locator("#battlePromptText").textContent(),/Cindot tried Candle Pop/);
      await page.keyboard.press("1");
      await page.keyboard.press("Escape");
      await visible(page,"#battleControls");
      assert.equal((await saved(page)).balls,5);
      await page.clock.runFor(550);
      assert.ok((await saved(page)).party[0].hp<21);
      await page.keyboard.press("Escape");
      await visible(page,"#battleControls",false);
    });
    await scenario("a fainted lead cannot attack and the response sends a healthy reserve out",async page=>{
      await encounter(page,{hp:0,throwRoll:.99,extra:true});
      assert.equal(await page.locator("#attackButton").isDisabled(),true);
      await page.keyboard.press("1");
      assert.equal((await saved(page)).active,0);
      await page.keyboard.press("2");
      await page.locator("#battlePromptText").getByText(/hurried out to help/).waitFor();
      assert.equal((await saved(page)).active,1);
      assert.equal((await saved(page)).party[0].hp,0);
    });
    await scenario("a solo fainted lead is brought back to the hut on a missed sphere",async page=>{
      await encounter(page,{hp:0,throwRoll:.99});
      await page.keyboard.press("2");
      await visible(page,"#battleControls",false);
      assert.deepEqual([(await saved(page)).x,(await saved(page)).y],[4,11]);
      assert.match(await page.locator("#journalText").textContent(),/tired crew back/);
    });
    await scenario("a delayed response cannot modify a newly restarted walk",async page=>{
      await page.clock.install();
      await encounter(page,{throwRoll:.99});
      await page.keyboard.press("2");
      assert.equal((await saved(page)).balls,4);
      await page.locator("#runButton").dispatchEvent("click");
      await visible(page,"#battleControls");
      page.once("dialog",d=>d.accept());
      await page.locator("#resetButton").click();
      await visible(page,"#battleControls",false);
      const before=await saved(page);
      await page.clock.runFor(800);
      assert.deepEqual(await saved(page),before);
      assert.deepEqual([before.x,before.y,before.balls],[11,12,5]);
    });
    await scenario("equal-level captures do not receive the stronger lead bonus",async page=>{
      await encounter(page,{level:2,throwRoll:.20});
      await page.keyboard.press("2");
      await page.locator("#battlePromptText").getByText(/gentle bump/).waitFor();
      assert.deepEqual((await saved(page)).caught,["pipkin"]);
      assert.equal((await saved(page)).balls,4);
    });
  } finally {await browser.close();}
  if(process.env.COVERAGE_OUTPUT)writeFileSync(process.env.COVERAGE_OUTPUT,JSON.stringify(map.toJSON()));
  const c=map.fileCoverageFor("game.ts");
  for(const [k,v] of Object.entries(c.toSummary().data)){
    if(k==="lines"||k==="branches")console.log(`First-party app ${k}: ${v.covered}/${v.total} (${(100*v.covered/v.total).toFixed(2)}%)`);
  }
  console.log("Uncovered lines:",c.getUncoveredLines().join(","));
  const missed=Object.entries(c.b).flatMap(([k,hits])=>hits.flatMap((hit,i)=>hit?[]:[c.data.branchMap[k].locations[i]?.start.line??c.data.branchMap[k].line]));
  console.log("Uncovered branch outcomes:",missed.join(","));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
