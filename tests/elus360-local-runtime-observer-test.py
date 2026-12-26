import importlib.util, json, unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

path = Path(__file__).resolve().parents[1] / "scripts/elus360-portainer-redeploy.py"
spec = importlib.util.spec_from_file_location("observer", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class LocalObserver(unittest.TestCase):
    def setUp(self):
        self.sha = "a"*40
        self.refs = {}
        self.rows = {}
        self.images = {}
        for i,(var,pkg,name) in enumerate(m.SERVICES):
            role = var.removesuffix("_IMAGE").lower()
            digest = "sha256:" + str(i+1)*64
            iid = "sha256:" + str(i+4)*64
            ref = f"{m.IMAGE_NS}/{pkg}:1.153.1@{digest}"
            self.refs[pkg] = ref
            self.rows[role] = dict(id=str(i+7)*64,image=iid,pin=ref,running=True,healthy=True)
            self.images[iid] = {"Id":iid,"RepoDigests":[f"{m.IMAGE_NS}/{pkg}@{digest}"],
                "Config.Labels":{"org.opencontainers.image.source":f"https://github.com/{m.REPO}",
                                 "org.opencontainers.image.revision":self.sha}}

    def test_complete_and_no_update(self):
        with patch.object(m,"local_inspect",side_effect=lambda k,n,f:self.images[n]), \
             patch.object(m,"http_json",side_effect=AssertionError("unexpected public health request")), \
             patch.object(m,"local_containers",return_value=self.rows):
            s=m.observe_local(self.rows,m.local_release(self.rows),self.refs,self.sha)
        self.assertEqual(s["published_release"],"v1.153.1")
        self.assertTrue(s["observer_only"])
        self.assertFalse(s["supports_forced_update"])
        self.assertEqual(len(s["services"]),3)

    def test_tag_qualified_repo_digest_from_docker(self):
        for var, pkg, _ in m.SERVICES:
            role = var.removesuffix("_IMAGE").lower()
            iid = self.rows[role]["image"]
            self.images[iid]["RepoDigests"] = [self.refs[pkg]]
        with patch.object(m,"local_inspect",side_effect=lambda k,n,f:self.images[n]), \
             patch.object(m,"http_json",side_effect=AssertionError("unexpected public health request")), \
             patch.object(m,"local_containers",return_value=self.rows):
            s=m.observe_local(self.rows,m.local_release(self.rows),self.refs,self.sha)
        self.assertEqual(s["published_release"],"v1.153.1")
        self.assertEqual(len(s["services"]),3)

    def test_wrong_tag_qualified_repo_digest_is_rejected(self):
        for var, pkg, _ in m.SERVICES:
            role = var.removesuffix("_IMAGE").lower()
            iid = self.rows[role]["image"]
            self.images[iid]["RepoDigests"] = [self.refs[pkg].replace("1.153.1","1.154.0")]
        with patch.object(m,"local_inspect",side_effect=lambda k,n,f:self.images[n]), \
             patch.object(m,"http_json",side_effect=AssertionError("unexpected public health request")), \
             patch.object(m,"local_containers",return_value=self.rows):
            with self.assertRaisesRegex(ValueError,"evidencia"):
                m.observe_local(self.rows,"v1.153.1",self.refs,self.sha)

    def test_divergence(self):
        self.rows["worker"]["pin"]=self.rows["worker"]["pin"].replace("1.153.1","1.154.0")
        with self.assertRaises(ValueError): m.local_release(self.rows)

    def test_bad_digest_and_race(self):
        with patch.object(m,"local_inspect",side_effect=lambda k,n,f:self.images[n]), \
             patch.object(m,"http_json",side_effect=AssertionError("unexpected public health request")), \
             patch.object(m,"local_containers",return_value={}):
            with self.assertRaisesRegex(ValueError,"mudou"): m.observe_local(self.rows,"v1.153.1",self.refs,self.sha)
            self.images[self.rows["worker"]["image"]]["RepoDigests"]=[]
            with self.assertRaisesRegex(ValueError,"evidencia"): m.observe_local(self.rows,"v1.153.1",self.refs,self.sha)

    def test_send_only_to_verified_app(self):
        result=SimpleNamespace(returncode=0,stdout="ELUS360_HEARTBEAT_ACCEPTED\n")
        with patch.object(m,"local_containers",return_value=self.rows), \
             patch.object(m,"official_release",return_value=(self.refs,self.sha)), \
             patch.object(m,"observe_local",return_value={"observer_only":True}), \
             patch.object(m.subprocess,"run",return_value=result) as run:
            m.local_heartbeat("auto")
        self.assertIn(self.rows["app"]["id"],run.call_args.args[0])
        self.assertEqual(json.loads(run.call_args.kwargs["input"])["kind"],"runtime_observation")
        self.assertNotIn("PORTAINER",run.call_args.kwargs["input"])

if __name__=="__main__":
    unittest.main()
