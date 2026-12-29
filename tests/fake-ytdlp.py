#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
a=sys.argv[1:]
root=Path(os.environ["YTH_TEST_ROOT"])
if "--version" in a:
 print("mock-2026.12.27");sys.exit(0)
if "--help" in a:
 print("--js-runtimes --ignore-no-formats-error");sys.exit(0)
if "--search" in a:
 mode,query,cont=a[1],a[2],a[3] if len(a)>3 else ""
 items=[{"id":f"mockvideo{i:02d}","title":f"{query} ({mode}) #{i}","channel":"Test channel","duration":"5:00","published":"1 day ago","views":"1K views","thumb":"","ageSec":86400} for i in (range(1,3) if not cont else [3])]
 print(json.dumps({"items":items,"continuation":"" if cont else "page2"}))
 sys.exit(0)
with (root/"calls.jsonl").open("a") as f: f.write(json.dumps({"args":a,"time":time.time()})+"\n")
if "--flat-playlist" in a:
 for i in range(1,4):
  print(json.dumps({"id":f"mockvideo{i:02d}","title":f"Mock video {i}","playlist_channel":"Test channel"}))
 sys.exit(0)
v=a[-1][-11:]
if "--write-comments" in a:
 print(json.dumps({
  "id":v,"title":f"Title {v}","channel":"Test channel",
  "comments":[
   {"id":"c1","author":"Alice","text":"Great video!","like_count":12,"_time_text":"1 day ago","parent":"root","is_pinned":True},
   {"id":"c2","author":"Creator","text":"Thanks!","like_count":3,"_time_text":"2 hours ago","parent":"c1","author_is_uploader":True}
  ]
 }))
 sys.exit(0)
if v=="mockvideo02" and not (root/"allow").exists():
 print("ERROR: HTTP Error 429: Too Many Requests",file=sys.stderr);sys.exit(1)
if v=="mockvideo03" and (root/"verify").exists():
 print("ERROR: Sign in to confirm you're not a bot",file=sys.stderr);sys.exit(1)
if v=="mockvideo03" and (root/"transient-once").exists():
 (root/"transient-once").unlink()
 print("ERROR: Temporary network failure: connection reset",file=sys.stderr);sys.exit(1)
out=Path(a[a.index("-o")+1].replace("%(ext)s","en.json3"))
out.write_text(json.dumps({"events":[{"tStartMs":0,"segs":[{"utf8":"Synthetic transcript "+v}]}]}))
