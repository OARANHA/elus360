-- manifest: Remove o provedor Chutes do molde de IA das empresas novas; a IA incluída ELUS360 passa a ser OpenAI-compatível pré-configurada e não é copiada pelo molde.

-- 9096/9902 permanecem imutáveis: atualiza apenas a definição EFETIVA instalada.
-- Sem Chutes: binding de provedor removido não é copiado para empresa nova.
create or replace function public.fn_llm_do_molde_de_ia()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_llm jsonb;
begin
  select jsonb_build_object(
           'provider', o.settings->'llm'->>'provider',
           'default_model', o.settings->'llm'->>'default_model')
    into v_llm
    from public.platform_settings ps
    join public.organizations o on o.id = ps.molde_de_ia_org_id
   where ps.id = 1
     and o.settings->'llm'->>'provider' in ('anthropic', 'openai', 'openrouter')
     and coalesce(btrim(o.settings->'llm'->>'default_model'), '') <> '';
  return v_llm;
end;
$$;

revoke execute on function public.fn_llm_do_molde_de_ia() from public, anon, authenticated;

create or replace function public.fn_molde_de_ia_na_org_nova()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_molde          uuid;
  v_copiadas       integer := 0;
  v_deixadas       integer := 0;
  v_llm            jsonb;
  v_padrao_copiado boolean;
begin
  select ps.molde_de_ia_org_id into v_molde
    from public.platform_settings ps
   where ps.id = 1;
  if v_molde is null then
    return null;
  end if;

  with copiadas as (
    insert into public.ai_purpose_bindings
      (organization_id, purpose, provider, credential_id, model_id, base_url, is_enabled)
    select new.id, b.purpose, b.provider, null::uuid, b.model_id, null::text, b.is_enabled
      from public.ai_purpose_bindings b
     where b.organization_id = v_molde
       and nullif(btrim(b.base_url), '') is null
       and b.provider in ('anthropic', 'openai', 'openrouter')
    on conflict (organization_id, purpose) do nothing
    returning 1
  )
  select count(*) into v_copiadas from copiadas;

  select count(*) into v_deixadas
    from public.ai_purpose_bindings b
   where b.organization_id = v_molde
     and not (nullif(btrim(b.base_url), '') is null
              and b.provider in ('anthropic', 'openai', 'openrouter'));

  -- O padrão foi decidido pelo BEFORE (`fn_seed_org_llm_defaults`); aqui só se
  -- confere se ele é o do molde, para a auditoria dizer a verdade.
  v_llm := public.fn_llm_do_molde_de_ia();
  v_padrao_copiado := v_llm is not null
    and ((new.settings->'llm')->>'provider') is not distinct from (v_llm->>'provider')
    and ((new.settings->'llm')->>'default_model') is not distinct from (v_llm->>'default_model');

  if v_copiadas = 0 and not v_padrao_copiado then
    return null;
  end if;

  insert into public.api_audit_log
    (organization_id, action, resource_type, resource_id, bypassed_rls, metadata)
  values (
    new.id, 'ai.molde_de_ia_aplicado', 'organization', new.id, true,
    jsonb_build_object(
      'molde_org_id', v_molde,
      'funcoes_copiadas', v_copiadas,
      'funcoes_deixadas', v_deixadas,
      'padrao_copiado', v_padrao_copiado,
      'padrao', case when v_padrao_copiado then v_llm end));
  return null;
end;
$$;

revoke execute on function public.fn_molde_de_ia_na_org_nova() from public, anon, authenticated;

notify pgrst, 'reload schema';
