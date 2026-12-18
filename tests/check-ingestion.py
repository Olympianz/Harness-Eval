"""Integration check against a disposable NAS-mode instance on localhost:25438.

Initialize an empty harness_workspace table using the project's schema. Set
WORKSPACE_TOKEN and TRACE_INGEST_TOKEN to its test credentials, with ingestion
restricted to the default project. The fixture intentionally remains for UI checks.
"""
import concurrent.futures
import json
import os
import subprocess
import tempfile
from pathlib import Path
from urllib import request,error
base="http://127.0.0.1:25438"
project="default"
def api(method,path,token,data=None):
    req=request.Request(base+path,method=method,headers={"Content-Type":"application/json","Authorization":"Bearer "+token},
                        data=None if data is None else json.dumps(data).encode())
    try:
        with request.urlopen(req,timeout=12) as res: return res.status,json.load(res)
    except error.HTTPError as e: return e.code,json.loads(e.read())
ui=os.environ['WORKSPACE_TOKEN']
agent=os.environ['TRACE_INGEST_TOKEN']
route="/api/traces?project=default"
projects=[{"id":p,"name":p,"rows":[]} for p in ["default","two"]]
ws={"projects":projects,"active":"default"}
if api("GET","/api/workspace",ui) != (200,{"data":None,"revision":0}):
    raise SystemExit("Integration check requires an empty disposable workspace on localhost:25438")
assert api("PUT","/api/workspace",ui,{"data":ws,"revision":0})[0]==200
with tempfile.TemporaryDirectory() as tmp:
    records=[]
    for fmt,ext,version in (("hermes","jsonl","v1"),("generic","json","v2"),("codex","jsonl","v1"),("otlp","json","v2")):
        path=subprocess.check_output(["python3","tools/collect-trace.py",fmt,f"examples/local-agents/{fmt}.{ext}","--project",project,"--case","cdd","--version",version,"--outbox",tmp],text=True).strip()
        result=json.loads(subprocess.check_output(["python3","tools/push-trace.py",path,"--url",base]))
        assert result["status"]=="created"
        records.append(json.loads(Path(path).read_text()))
    # End-to-end DSH path: compressed session log -> dsh-trace sync -> collect -> push -> API.
    dsh_events=[
        {"type":"session","version":4,"id":"sess-e2e","createdAt":900,"cwd":"/tmp/synthetic","isSeeded":False,"delegationDepth":0},
        {"type":"model/selection","seq":1,"time":910,"data":{"provider":"deepseek","model":"deepseek-v4-flash"}},
        {"type":"session/title","seq":2,"time":920,"data":{"title":"SECRET_DSH_TITLE_MARKER","messageSeqs":[],"source":{"kind":"provider"}}},
        {"type":"turn/start","seq":3,"time":1000,"data":{"turn":1}},
        {"type":"assistant/message","seq":4,"time":1100,"data":{"turn":1,"step":1,"message":{"role":"assistant","content":[{"type":"text","text":"SECRET_DSH_TEXT_MARKER"}],"source":{"kind":"model"},"id":"a1"},"usage":{"inputTokens":10,"outputTokens":5,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":42}}},
        {"type":"tool/call","seq":5,"time":1200,"data":{"turn":1,"step":1,"callId":"c1","name":"read_file","arguments":"SECRET_DSH_ARG_MARKER"}},
        {"type":"tool/result","seq":6,"time":1300,"data":{"turn":1,"step":1,"message":{"role":"tool","source":{"kind":"tool"},"toolCallId":"c1","content":[{"type":"text","text":"SECRET_DSH_OUTPUT_MARKER"}],"isError":False,"id":"r1"}}},
        {"type":"turn/end","seq":7,"time":2000,"data":{"turn":1,"reason":{"kind":"completed"}}},
    ]
    session_dir=Path(tmp)/"dsh"/"sessions"/"workspace-a"/"sess-e2e"
    session_dir.mkdir(parents=True)
    session_file=session_dir/"session.v4.jsonl.zstd"
    jsonl="\n".join(json.dumps(event,ensure_ascii=False) for event in dsh_events)+"\n"
    compress="const fs=require('node:fs'),zlib=require('node:zlib');const p=process.argv[1];const data=fs.readFileSync(0);fs.writeFileSync(p,zlib.zstdCompressSync(data));"
    subprocess.run(["node","-e",compress,str(session_file)],input=jsonl,text=True,check=True)
    dsh_env=dict(os.environ,HARNESS_EVAL_URL=base,TRACE_INGEST_TOKEN=agent,PROJECT_ID=project)
    dsh_summary=json.loads(subprocess.check_output(["node","tools/dsh-trace.mjs","sync","--session",str(session_file),"--project",project,"--outbox",tmp,"--json"],env=dsh_env,text=True))
    assert dsh_summary["ok"] is True and len(dsh_summary["items"])==1,dsh_summary
    dsh_item=dsh_summary["items"][0]
    assert dsh_item["status"]=="created" and dsh_item["runId"]=="sess-e2e-turn-1",dsh_item
    assert dsh_item["caseId"]=="sess-e2e" and dsh_item["title"]=="DeepSeek Harness · sess-e2e · turn 1",dsh_item
    dsh_record=json.loads(Path(dsh_item["file"]).read_text())
    assert dsh_record["source"]=="deepseek-harness" and dsh_record["tokens"]==42,dsh_record
    assert dsh_record["steps"]==[{"stage":"Tool","name":"read_file","status":"ok"}],dsh_record
    assert "SECRET_DSH_" not in json.dumps(dsh_record,ensure_ascii=False)
    first=records[0]
    assert api("POST",route,agent,first)[1]["status"]=="duplicate"
    assert api("POST",route,agent,dict(first,title="collision"))[0]==409
    assert api("POST",route,"invalid",first)[0]==401
    assert api("POST","/api/traces?project=two",agent,dict(first,projectId="two"))[0]==401
    assert api("POST",route,agent,dict(first,projectId="two"))[0]==400
    assert api("GET","/api/workspace",agent)[0]==401
    assert api("POST",route,agent,dict(first,steps="bad"))[0]==400
    assert api("POST",route,agent,dict(first,steps=[{"stage":"Tool","name":"bad\u0000tool","status":"ok"}]))[0]==400
    assert api("POST",route,agent,dict(first,runId="nul-summary",inputSummary="bad\u0000summary"))[0]==400
    original=api("GET","/api/workspace",ui)[1]
    def send(i):
        return api("POST",route,agent,dict(first,runId="parallel-"+str(i%4)))[0]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        statuses=list(pool.map(send,range(12)))
    assert statuses.count(201)==4 and statuses.count(200)==8,statuses
    assert api("PUT","/api/workspace",ui,original)[0]==409
    saved=api("GET","/api/workspace",ui)[1]
    rows=saved["data"]["projects"][0]["rows"]
    assert len(rows)==9 and saved["revision"]==10 and not saved["data"]["projects"][1]["rows"]
    dsh_row=next(r for r in rows if r["origin"]["source"]=="deepseek-harness" and r["origin"]["runId"]=="sess-e2e-turn-1")
    assert dsh_row["caseId"]=="sess-e2e" and dsh_row["success"] is None and not dsh_row["inDataset"]
    row=next(r for r in rows if r["origin"]["source"]=="hermes" and r["origin"]["runId"]==first["runId"])
    assert row["success"] is None and not row["inDataset"]
    row.update(note="human label",inDataset=True,success=True)
    dsh_row.update(note="dsh human label",inDataset=True,success=False)
    assert api("PUT","/api/workspace",ui,saved)[0]==200
    assert api("POST",route,agent,first)[1]["status"]=="duplicate"
    dsh_replay=json.loads(subprocess.check_output(["node","tools/dsh-trace.mjs","sync","--session",str(session_file),"--project",project,"--outbox",tmp,"--json"],env=dsh_env,text=True))
    assert dsh_replay["ok"] is True and len(dsh_replay["items"])==1,dsh_replay
    assert dsh_replay["items"][0]["status"]=="duplicate" and dsh_replay["items"][0]["runId"]=="sess-e2e-turn-1",dsh_replay
    final=api("GET","/api/workspace",ui)[1]
    assert final["revision"]==11 and any(r["note"]=="human label" for r in final["data"]["projects"][0]["rows"])
    final_dsh_rows=[r for r in final["data"]["projects"][0]["rows"] if r["origin"]["source"]=="deepseek-harness" and r["origin"]["runId"]=="sess-e2e-turn-1"]
    assert len(final_dsh_rows)==1,final_dsh_rows
    final_dsh_row=final_dsh_rows[0]
    assert final_dsh_row["note"]=="dsh human label" and final_dsh_row["inDataset"] is True and final_dsh_row["success"] is False,final_dsh_row
print("PASS 4 CLI adapters + DSH zstd sync end-to-end, real API/PG receipts, replay, conflict, isolation, concurrency, stale UI writes, annotation preservation.")
