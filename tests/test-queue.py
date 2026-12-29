import json, os, subprocess, tempfile,time, urllib.request,urllib.error
from pathlib import Path
base=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as tmp:
 root=Path(tmp); data=root/"downloads"; port=18736
 env=dict(os.environ,HOST="127.0.0.1",PORT=str(port),YTH_DATA_DIR=str(data),YTH_YTDLP=str(base/"tests/fake-ytdlp.py"),YTH_TEST_ROOT=str(root),YTH_COOKIES_FILE="")
 def req(path,body=None):
  r=urllib.request.Request(f"http://127.0.0.1:{port}"+path,data=None if body is None else json.dumps(body).encode(),headers={"Content-Type":"application/json"})
  try:
   with urllib.request.urlopen(r,timeout=2) as f:return f.status,json.loads(f.read())
  except urllib.error.HTTPError as e:return e.code,json.loads(e.read())
 def start():
  p=subprocess.Popen(["node","server.ts"],cwd=base,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
  for _ in range(100):
   try:
    req("/api/jobs");return p
   except OSError:time.sleep(.1)
  raise RuntimeError(p.stderr.read().decode())
 def stop(p):
  p.terminate();p.wait(timeout=5)
 def state(id,wanted):
  for _ in range(350):
   _,j=req("/api/job?id="+id)
   if j["state"]==wanted:return j
   if j["state"] in ("error","complete") and j["state"]!=wanted:raise RuntimeError(j)
   time.sleep(.2)
  raise RuntimeError("timed out")
 p=start()
 try:
  _,a=req("/api/start",{"url":"https://www.youtube.com/@test","lang":"en"})
  id=a["id"];j=state(id,"paused")
  assert (j["counts"]["done"],j["counts"]["pending"])==(1,2),j
  calls=[json.loads(x) for x in (root/"calls.jsonl").read_text().splitlines()]
  assert len(calls)==3,calls
  assert calls[2]["time"]-calls[1]["time"]>=4.9
  stop(p);p=start()
  assert req("/api/job?id="+id)[1]["state"]=="paused"
  # Simulated provider restores access, then challenges the next video.
  (root/"allow").touch();(root/"verify").touch()
  assert req("/api/job/retry?id="+id,{})[0]==202
  j=state(id,"paused")
  assert (j["counts"]["done"],j["counts"]["pending"])==(2,1),j
  calls=[json.loads(x) for x in (root/"calls.jsonl").read_text().splitlines()]
  assert len(calls)==5,calls
  assert "mockvideo01" not in calls[3]["args"][-1]
  combined=next(data.glob("*/ALL_SUBTITLES.txt")).read_text()
  assert "Synthetic transcript mockvideo01" in combined and "Synthetic transcript mockvideo02" in combined
  assert "Synthetic transcript mockvideo03" not in combined
  # A new channel run reuses both successful local files.
  (root/"verify").unlink();(root/"transient-once").touch()
  _,a2=req("/api/start",{"url":"https://www.youtube.com/@other","lang":"en"})
  fresh=state(a2["id"],"complete")
  assert fresh["counts"]["done"]==3,fresh
  calls=[json.loads(x) for x in (root/"calls.jsonl").read_text().splitlines()]
  assert len(calls)==8,calls
  assert calls[-1]["args"][-1].endswith("mockvideo03")
  assert calls[-2]["args"][-1].endswith("mockvideo03")
  assert calls[-1]["time"]-calls[-2]["time"]>=4.9
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{a2['id']}/all.md") as f:
   md=f.read().decode();assert "## Mock video 1" in md and "Synthetic transcript mockvideo03" in md
  # Single video URL fetch + comments fetch (defaults to limit='all')
  _,sv=req("/api/start",{"url":"https://youtu.be/mockvideo01","lang":"en","fetchComments":True})
  sj=state(sv["id"],"complete")
  assert sj["counts"]["done"]==1 and sj["videos"][0]["commentsCount"]==2,sj
  _,cm=req(f"/api/job/comments?id={sv['id']}&vid=mockvideo01")
  assert cm["total"]==2 and cm["limit"]=="all" and cm["comments"][0]["author"]=="Alice",cm
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{sv['id']}/mockvideo01-comments.txt") as f:
   ctxt=f.read().decode();assert "Great video!" in ctxt and "↳ Creator" in ctxt
  import io,zipfile
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{sv['id']}/archive.zip") as f:
   zf=zipfile.ZipFile(io.BytesIO(f.read()))
   names=zf.namelist()
   assert "ALL_SUBTITLES.txt" in names and any(n.startswith("comments/") for n in names),names
  # On-demand comments on any video in any job (default limit='all' when omitted)
  st,cm2=req(f"/api/job/comments?id={a2['id']}&vid=mockvideo02",{"sort":"new"})
  assert st==200 and cm2["total"]==2 and cm2["sort"]=="new" and cm2["limit"]=="all",cm2
  # Automatic word-count splitting for both .md and .txt
  _,pinfo=req(f"/api/job/parts?id={a2['id']}&format=md&maxWords=50")
  assert pinfo["partsCount"]>=2 and len(pinfo["files"])==pinfo["partsCount"],pinfo
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{a2['id']}/all.md?maxWords=50") as f:
   szf=zipfile.ZipFile(io.BytesIO(f.read()))
   snames=szf.namelist()
   assert len(snames)>=2 and all(n.endswith(".md") for n in snames),snames
   assert "(Part 1 of " in szf.read(snames[0]).decode()
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{a2['id']}/all.txt?maxWords=50&part=1") as f:
   p1=f.read().decode();assert "(Part 1 of " in p1
  with urllib.request.urlopen(f"http://127.0.0.1:{port}/files/{a2['id']}/all.txt?maxWords=50&part=2") as f:
   p2=f.read().decode();assert "(Part 2 of " in p2
  # Manual search + manual video selection job
  _,sr=req("/api/search?q=Apple+Max+Pro&mode=broad")
  assert len(sr["items"])==2 and sr["continuation"]=="page2",sr
  _,sr2=req("/api/search?q=Apple+Max+Pro&mode=broad&continuation=page2")
  assert len(sr2["items"])==1 and sr2["items"][0]["id"]=="mockvideo03",sr2
  _,mj=req("/api/start",{"videos":[{"id":"mockvideo01","title":"Apple 10"},{"id":"mockvideo03","title":"Apple Max Pro"}],"title":"Search: Apple","lang":"en"})
  mres=state(mj["id"],"complete")
  assert mres["counts"]["done"]==2 and mres["channel"]=="Search: Apple",mres
  print("PASS: sequential, paced, 429 and bot pause, checkpoint survives restart, no refetch of completed transcript, cross-channel cache, one transient retry, Markdown output, single video + comments (default all) + ZIP + auto word-split + manual search")
 finally:
  if p.poll() is None:stop(p)
