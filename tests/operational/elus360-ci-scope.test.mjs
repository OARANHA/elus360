import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../../scripts/elus360-ci-scope.mjs";
const cases = [
  [
    ":100644 100644 1234567 7654321 M\u0000README.md\u0000",
    "docs"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000LICENSE\u0000:000000 100644 1234567 7654321 A\u0000docs/brand/logo.webp\u0000",
    "docs"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000README.md\u0000:100644 100644 1234567 7654321 M\u0000app/page.tsx\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000supabase/baseline.sql\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000docs/specs/x.md\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000public/brand/elus/logo.png\u0000",
    "full"
  ],
  [
    ":100644 120000 1234567 7654321 T\u0000README.md\u0000",
    "full"
  ],
  [
    ":100644 000000 1234567 7654321 D\u0000README.md\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000.github/workflows/ci.yml\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000README.md\napp/page.tsx\u0000",
    "full"
  ],
  [
    "",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000README.md",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000README.md\u0000:100644 100644 1234567 7654321 M\u0000pnpm-lock.yaml\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000lib/agent-engine/playbooks/platform.md\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000docs/brand/../x.svg\u0000",
    "full"
  ],
  [
    ":100644 100644 1234567 7654321 M\u0000README.md\n\u0000",
    "full"
  ]
];
for (const [input, expected] of cases) test("scope: " + JSON.stringify(input), () => assert.equal(classify(input), expected));

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const ci = readFileSync(".github/workflows/ci.yml","utf8");
function script(job) {
  const lines=ci.split("\n");
  const start=lines.indexOf("  "+job+":");
  const run=lines.findIndex((l,i)=>i>start&&l.trim()==="run: |");
  if(start<0||run<0)throw new Error("aggregator missing");
  const indent=lines[run+1].match(/^ */)[0].length;
  const result=[];
  for(const l of lines.slice(run+1)){if(l.trim()&&l.match(/^ */)[0].length<indent)break;result.push(l.slice(indent));}
  return result.join("\n");
}
for(const event of ["pull_request","push"]) for(const mode of ["docs","full",""]) for(const gate of ["success","failure","cancelled","skipped"]) for(const part of ["success","failure","cancelled","skipped"]){
  const ok=gate==="success"&&((event==="pull_request"&&mode==="docs"&&part==="skipped")||(mode==="full"&&part==="success"));
  test("verify: "+[event,mode,gate,part].join("/"),()=>{
    const body=script("verify").replaceAll("${{ needs.elus-doc-scope.result }}",gate).replaceAll("${{ needs.elus-doc-scope.outputs.mode }}",mode).replaceAll("${{ github.event_name }}",event).replaceAll("${{ needs.verify-parte.result }}",part);
    assert.equal(spawnSync("bash",["-e","-c",body],{env:{...process.env,GITHUB_STEP_SUMMARY:"/dev/null"}}).status===0,ok);
  });
  test("invariants: "+[event,mode,gate,part].join("/"),()=>{
    assert.equal(spawnSync("bash",["-e","-c",script("invariants")],{env:{...process.env,EVENTO:event,ESCOPO:mode,ESCOPO_RESULT:gate,PORTAO:"success",PISO:"sim",MAJORS:part,GITHUB_STEP_SUMMARY:"/dev/null"}}).status===0,ok);
  });
}
