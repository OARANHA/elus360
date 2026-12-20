"""Tests for the Portainer schema compatibility gate (offline, no network)."""
import importlib.util
import json
import pathlib
import contextlib
import io
from unittest.mock import patch
import unittest
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

ROOT = pathlib.Path(__file__).resolve().parents[2]
CURRENT_RELEASE = json.loads((ROOT / "deploy/elus360-schema-contract.json").read_text())["release"]
SPEC = importlib.util.spec_from_file_location("gate", ROOT / "scripts" / "elus360-portainer-schema-gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


class FakeResponse:
    status = 200
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False


class GateTests(unittest.TestCase):
    def test_current_contract_exact_release(self):
        config = json.loads((ROOT / "deploy" / "elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(config, CURRENT_RELEASE)
        self.assertIn("importacoes_de_historico", tables)
        self.assertIn("runtime_confirmation", tables["system_version"])
        with self.assertRaises(ValueError):
            gate.validate_contract(config, "v1.102.0")
        with self.assertRaises(ValueError):
            gate.validate_contract(config, "v1.102.1")
        # v1.108.2 ja foi publicada com controller/contrato antigo.
        with self.assertRaises(ValueError):
            gate.validate_contract(config, "v1.108.2")
        # A tag v1.108.3 e imutavel: contrato novo exige release posterior.
        with self.assertRaises(ValueError):
            gate.validate_contract(config, "v1.108.3")

    def test_offline_publication_gate_never_contacts_database(self):
        for tag, expected in [(CURRENT_RELEASE, 0)] + [(tag, 3) for tag in ("v1.159.0", "v1.153.0", "v1.137.2", "v1.137.1", "v1.108.4") if tag != CURRENT_RELEASE]:
            with self.subTest(tag=tag), patch.object(gate, "check_schema") as check:
                with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
                    rc = gate.main(["--release", tag, "--contract-only"])
                self.assertEqual(rc, expected)
                check.assert_not_called()
                self.assertNotIn("ELUS360_SCHEMA_GREEN", out.getvalue())
                self.assertEqual("ELUS360_CONTRACT_OK" in out.getvalue(), expected == 0)
        workflow = (ROOT / ".github/workflows/elus360-release-manual.yml").read_text()
        guard = 'python3 scripts/elus360-portainer-schema-gate.py --release "$tag" --contract-only'
        self.assertIn(guard, workflow)
        self.assertLess(workflow.index(guard), workflow.index("docker/setup-buildx-action"))

    def test_release_requires_new_routing_and_automation_dependencies(self):
        config = json.loads((ROOT / "deploy/elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(config, CURRENT_RELEASE)
        self.assertTrue({"entry_pipeline_id", "entry_stage_id", "conversa_nova_cria_negocio"} <= set(tables["channel_sessions"]))
        self.assertIn("sector_id", tables["channel_routing_policies"])
        self.assertTrue({"capacity_unlimited", "online_any_time"} <= set(tables["attendant_availability"]))
        self.assertIn("last_seen_at", tables["automation_rule_runs"])

    def test_release_requires_phone_and_sector_runtime_dependencies(self):
        contract = json.loads((ROOT / "deploy" / "elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(contract, CURRENT_RELEASE)
        self.assertGreaterEqual(len(tables), 27)
        self.assertTrue({"phone_type", "phone_whatsapp"} <= set(tables["contacts"]))
        self.assertIn("sector_id", tables["conversations"])
        self.assertTrue({"id", "organization_id", "contact_id", "phone_number",
                         "tipo", "whatsapp", "wa_lid"} <= set(tables["contact_phones"]))
        self.assertTrue({"id", "organization_id", "name", "schedule"}
                        <= set(tables["attendant_sectors"]))
        self.assertTrue({"organization_id", "user_id", "sector_id"}
                        <= set(tables["attendant_sector_members"]))

    def test_v1152_requires_new_unconditional_runtime_schema(self):
        contract = json.loads((ROOT / "deploy" / "elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(contract, CURRENT_RELEASE)
        required = {
            "contacts": ["avatar_source"],
            "channel_sessions": ["label_color","health_probe_at"],
            "calendar_event_types": ["teto_de_vagas_por_dia"],
            "channel_knobs": ["horario_por_dia","conversas_novas_por_hora","conversas_novas_por_dia"],
            "agent_inbox_items": ["negocios"],
            "meta_ads_click_refs": ["client_ip_address","client_user_agent"],
            "mensagens_agendadas": ["media_storage_path","media_filename","media_mime","media_size_bytes"],
            "meta_ads_conversion_rules": ["meta_event_da_pagina"],
            "channel_session_health": ["episode_started_at","episode_drops","episode_origin"],
            "messages": ["abre_conversa"],
            "calendar_service_professionals": ["position"],
            "proposal_templates": ["mostrar_itens","mostrar_condicoes"],
            "channel_comments": ["id","organization_id","channel_session_id","provider","platform","external_id","post_id","post_url","author_id","author_username","author_name","text","contact_id","comment_created_at","created_at"],
            "efeitos_da_entrada": ["message_id","organization_id","iniciado_em","concluido_em"],
        }
        for table, columns in required.items():
            with self.subTest(table=table):
                self.assertTrue(set(columns) <= set(tables[table]))
        # Tables created only by optional module provisioning cannot block all deployments.
        for table in ("hotelaria_propriedades", "hotelaria_reservas",
                      "hotelaria_recebimentos", "canvas_ai_histories",
                      "feegow_conexoes", "feegow_recibos", "feegow_cadastros"):
            self.assertNotIn(table, tables)
        # A REST schema missing one new required column must fail closed.
        def opener(req, timeout):
            parsed = urlsplit(req.full_url)
            if parsed.path == "/rest/v1/channel_sessions":
                self.assertIn("health_probe_at", parse_qs(parsed.query)["select"][0].split(","))
                raise HTTPError(req.full_url, 400, "column absent", {}, None)
            return FakeResponse()
        self.assertEqual(
            gate.check_schema("https://abcdefghijklmnopqrst.supabase.co", "fake", tables, opener),
            ["channel_sessions: HTTP 400"],
        )

    def test_v1160_runtime_schedule_and_channel_contract(self):
        contract = json.loads((ROOT / "deploy/elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(contract, CURRENT_RELEASE)
        self.assertIn("conversa_pelo_celular_cria_negocio", tables["channel_sessions"])
        self.assertTrue({"scheduled_at", "to_version", "status", "created_by", "run_id",
                         "deferred_reason", "resolved_at"} <= set(tables["system_update_schedules"]))

    def test_computed_fields_remain_in_postgrest_selection(self):
        contract = json.loads((ROOT / "deploy" / "elus360-schema-contract.json").read_text())
        fields = contract.get("computed_fields", {})
        tables = gate.validate_contract(contract, CURRENT_RELEASE)
        required = {"conversations": {"contato_pessoal", "contato_dono_pessoal"},
                    "crm_leads": {"contato_pessoal"}, "voice_calls": {"contato_pessoal"}}
        for table, names in required.items():
            self.assertTrue(names <= set(fields.get(table, [])))
        for table, names in fields.items():
            self.assertTrue(set(names).isdisjoint(contract["tables"][table]))
            self.assertTrue(set(names) <= set(tables[table]))
        # Generic regression: even with a future release changing these fields,
        # the REST gate must still fail when a declared computed field is absent.
        sample = {"schema_version": 1, "release": CURRENT_RELEASE,
                  "tables": {"conversations": ["id"]},
                  "computed_fields": {"conversations": ["contato_pessoal"]}}
        def opener(req, timeout):
            self.assertEqual(parse_qs(urlsplit(req.full_url).query),
                             {"select": ["id,contato_pessoal"], "limit": ["0"]})
            raise HTTPError(req.full_url, 400, "computed field absent", {}, None)
        self.assertEqual(gate.check_schema("https://abcdefghijklmnopqrst.supabase.co",
                                          "fake", gate.validate_contract(sample, CURRENT_RELEASE),
                                          opener), ["conversations: HTTP 400"])

    def test_invalid_computed_field_contract_fails_closed(self):
        for computed in ({"unknown": ["field"]}, {"conversations": ["id"]},
                         {"conversations": ["bad;sql"]}, {"conversations": ["x", "x"]},
                         {"conversations": []}, []):
            with self.subTest(computed=computed), self.assertRaises(ValueError):
                gate.validate_contract({"schema_version": 1, "release": CURRENT_RELEASE,
                                        "tables": {"conversations": ["id"]},
                                        "computed_fields": computed}, CURRENT_RELEASE)

    def test_absent_phone_and_sector_tables_fail_closed_without_rows(self):
        contract = json.loads((ROOT / "deploy" / "elus360-schema-contract.json").read_text())
        tables = gate.validate_contract(contract, CURRENT_RELEASE)
        selected = []
        def opener(req, timeout):
            parsed = urlsplit(req.full_url)
            selected.append((parsed.path, parse_qs(parsed.query)))
            if parsed.path in ("/rest/v1/contact_phones", "/rest/v1/attendant_sectors"):
                raise HTTPError(req.full_url, 404, "module not installed", {}, None)
            return FakeResponse()
        failures = gate.check_schema("https://abcdefghijklmnopqrst.supabase.co", "fake", tables, opener)
        self.assertEqual(failures, ["contact_phones: HTTP 404", "attendant_sectors: HTTP 404"])
        self.assertEqual(len(selected), len(tables))
        self.assertTrue(all(req["limit"] == ["0"] for _, req in selected))
        self.assertFalse(any("fake" in repr(req) for req in selected))

    def test_zero_rows_and_no_secret_in_url(self):
        urls = []
        def opener(req, timeout):
            urls.append(req.full_url)
            self.assertIn("Bearer secret", req.headers.values())
            return FakeResponse()
        failures = gate.check_schema("https://abcdefghijklmnopqrst.supabase.co", "secret", {"contacts": ["id","zip_code"]}, opener)
        self.assertEqual(failures, [])
        self.assertEqual(parse_qs(urlsplit(urls[0]).query), {"select": ["id,zip_code"], "limit": ["0"]})
        self.assertNotIn("secret", urls[0])

    def test_missing_column_fails_closed_without_leaking_body(self):
        def opener(req, timeout):
            raise HTTPError(req.full_url, 400, "column absent and secret", {}, None)
        self.assertEqual(gate.check_schema("https://abcdefghijklmnopqrst.supabase.co", "secret", {"contacts": ["zip_code"]}, opener), ["contacts: HTTP 400"])

    def test_invalid_contract_or_missing_credentials(self):
        with self.assertRaises(ValueError):
            gate.validate_contract({"schema_version":1,"release":"v1.102.0","tables":{"x;DROP":["id"]}}, "v1.102.0")
        with self.assertRaises(ValueError):
            gate.check_schema("http://example.test", "secret", {"contacts": ["id"]})
        with self.assertRaises(ValueError):
            gate.check_schema("https://example.test", "", {"contacts": ["id"]})


if __name__ == "__main__":
    unittest.main()
