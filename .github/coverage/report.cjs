const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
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
  const browser=await chromium.launch();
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
  } finally {await browser.close();}
  const c=map.fileCoverageFor("game.ts");
  for(const [k,v] of Object.entries(c.toSummary().data)){
    if(k==="lines"||k==="branches")console.log(`First-party app ${k}: ${v.covered}/${v.total} (${(100*v.covered/v.total).toFixed(2)}%)`);
  }
  console.log("Uncovered lines:",c.getUncoveredLines().join(","));
  const missed=Object.entries(c.b).flatMap(([k,hits])=>hits.flatMap((hit,i)=>hit?[]:[c.data.branchMap[k].locations[i]?.start.line??c.data.branchMap[k].line]));
  console.log("Uncovered branch outcomes:",missed.join(","));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
