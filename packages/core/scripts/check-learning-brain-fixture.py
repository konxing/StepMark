"""Verify committed CC0 n-back fixture, optionally replay pinned upstream. No DB."""
import argparse,csv,hashlib,io,json
from pathlib import Path
from urllib.request import urlopen
DATA=Path(__file__).resolve().parents[3]/"docs/research/datasets/longitudinal-habit-ability"
FIELDS=("participant","group","session","n_back","hit","miss","correct_rejection","false_alarm","unknown")
LABELS=("Hit","Miss","Correct Rejection","False Alarm")
def parse(raw):
    result={k:[0]*5 for k in (1,2,3)}
    seen=set()
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8")),delimiter="\t"):
        if None in row or any(v is None for v in row.values()):
            raise ValueError("Invalid row")
        typ=row["trial_type"]
        if typ not in ("TARGET","DISTRACTOR"): continue
        k=int(row["n_back_condition"])
        key=(k,row["trial_number"])
        if key in seen or k not in result: raise ValueError("Invalid trial")
        seen.add(key)
        label=row["response_type"]
        idx=LABELS.index(label) if label in LABELS else 4
        if idx<4 and ((typ=="TARGET")!=(idx<2)): raise ValueError("Invalid response")
        result[k][idx]+=1
    return result
def main():
    p=argparse.ArgumentParser()
    p.add_argument("--verify-source",action="store_true")
    a=p.parse_args()
    m=json.loads((DATA/"learning-brain-manifest.json").read_text(encoding="utf-8"))
    expected={}
    with (DATA/"learning-brain-nback.csv").open(encoding="utf-8",newline="") as f:
        r=csv.DictReader(f)
        if tuple(r.fieldnames or ())!=FIELDS: raise ValueError("Schema")
        for row in r:
            key=(row["participant"],row["group"],int(row["session"]),int(row["n_back"]))
            v=[int(row[k]) for k in FIELDS[4:]]
            if key in expected or min(v)<0 or sum(v[:2])!=10 or sum(v[2:4])!=40 or v[4]!=0: raise ValueError("Counts")
            expected[key]=v
    keys={(f["participant"],f["group"],f["session"],k) for f in m["files"] for k in (1,2,3)}
    if set(expected)!=keys or len(expected)!=81 or len(m["files"])!=27 or len({k[0] for k in keys})!=9: raise ValueError("Coverage")
    print("81 rows, 4050 trials, structure verified.")
    if a.verify_source:
        ds=m["dataset"]
        for f in m["files"]:
            url="https://raw.githubusercontent.com/"+ds["repository"]+"/"+ds["revision"]+"/"+f["path"]
            with urlopen(url,timeout=30) as response: raw=response.read(100001)
            digest=hashlib.sha1(b"blob "+str(len(raw)).encode()+b"\x00"+raw).hexdigest()
            if len(raw)>100000 or digest!=f["gitBlobSha1"]: raise ValueError("Source hash")
            for k,v in parse(raw).items():
                if v!=expected[(f["participant"],f["group"],f["session"],k)]: raise ValueError("Source count")
        print("27 source files verified.")
if __name__=="__main__": main()
