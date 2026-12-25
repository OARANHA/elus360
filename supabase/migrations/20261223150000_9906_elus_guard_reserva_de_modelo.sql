-- manifest: Forward ELUS 9906 — permite reserve_provider/reserve_model na criacao guardada de versao (copia interna de reserva de modelo); sem escrita direta, DDL destrutiva ou alteracao de grants.
-- Corrige o delta upstream 1.177.0 (copia de reserva de modelo em rascunho novo/reversao)
-- sem reabrir INSERT/UPDATE direto: a unica via de escrita continua sendo
-- fn_elus_ai_draft_save_guarded / fn_elus_ai_version_create_guarded.
-- As duas colunas ja existem desde a migration 9368; aqui entram na allowlist e no
-- INSERT da RPC guardada, mantendo tenant, lock, grants e bypass MFA no SQL.

create or replace function public.fn_elus_ai_version_create_guarded(
  p_org uuid, p_agent uuid, p_payload jsonb, p_platform_bypass boolean default false
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $elus_create$
declare
  v_grants jsonb;
  v_reference public.ai_agent_versions%rowtype;
  v_next integer;
  v_key text;
  v_grant text;
  v_row jsonb;
  v_values public.ai_agent_versions%rowtype;
begin
  if current_user <> 'service_role' or auth.role() is distinct from 'service_role' then
    raise exception 'elus_ai_version_create_restricted' using errcode='42501';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'elus_ai_version_create_invalid' using errcode='22023';
  end if;
  -- Somente campos de versão permitidos; org/agent/id/status e número
  -- são sempre escolhidos nesta transação, jamais a partir do request.
  for v_key in select jsonb_object_keys(p_payload) loop
    if v_key <> all(array[
      'system_prompt','provider','model','credential_id','tool_ids',
      'trigger_config','channel_session_id','max_steps','token_budget',
      'cost_budget_cents','history_message_window','history_token_window',
      'handoff_keywords','handoff_tool_enabled','handoff_legal_enabled',
      'proposal_ai_draft_enabled','cases_enabled','split_messages',
      'split_max_chars','inbound_debounce_ms','followup','operator_enabled',
      'operator_model','operator_tool_ids','pipeline_ids',
      'knowledge_source_ids','skill_names','image_vision_enabled',
      'reply_min_interval_ms','voz_enabled','voz_quando','reserve_provider',
      'reserve_model','created_by'
    ]::text[]) then
      raise exception 'elus_ai_version_create_column_restricted' using errcode='42501';
    end if;
  end loop;
  select ai_autonomy into v_grants from public.organizations
    where id=p_org for update;
  if not found then return jsonb_build_object('error','organization_not_found'); end if;
  perform 1 from public.ai_agents where id=p_agent and organization_id=p_org
    and archived_at is null for update;
  if not found then return jsonb_build_object('error','agent_not_found'); end if;
  select * into v_reference from public.ai_agent_versions
    where organization_id=p_org and agent_id=p_agent
    order by version_number desc limit 1;
  if not found then return jsonb_build_object('error','reference_not_found'); end if;
  if not coalesce(p_platform_bypass,false) then
    for v_key,v_grant in
      select column_name,grant_name from (values
        ('provider','provider'),('model','model'),
        ('credential_id','credentials'),('operator_model','operator_model')
      ) as t(column_name,grant_name)
    loop
      if p_payload ? v_key
        and (p_payload->v_key) is distinct from (to_jsonb(v_reference)->v_key)
        and (v_grants->v_grant) is distinct from 'true'::jsonb
      then return jsonb_build_object('error','forbidden_platform_ai'); end if;
    end loop;
  end if;
  select coalesce(max(version_number),0)+1 into v_next
    from public.ai_agent_versions where organization_id=p_org and agent_id=p_agent;
  select * into v_values from jsonb_populate_record(
    null::public.ai_agent_versions,p_payload);
  insert into public.ai_agent_versions (
    organization_id,agent_id,version_number,system_prompt,provider,model,
    credential_id,tool_ids,trigger_config,channel_session_id,max_steps,
    token_budget,cost_budget_cents,history_message_window,history_token_window,
    handoff_keywords,handoff_tool_enabled,handoff_legal_enabled,
    proposal_ai_draft_enabled,cases_enabled,split_messages,split_max_chars,
    inbound_debounce_ms,followup,operator_enabled,operator_model,operator_tool_ids,
    pipeline_ids,knowledge_source_ids,skill_names,image_vision_enabled,
    reply_min_interval_ms,voz_enabled,voz_quando,reserve_provider,reserve_model,
    status,created_by
  ) values (
    p_org,p_agent,v_next,v_values.system_prompt,v_values.provider,v_values.model,
    v_values.credential_id,coalesce(v_values.tool_ids,'{}'::text[]),
    coalesce(v_values.trigger_config,
      '{"events":["message"],"filters":{},"concurrency":"one_per_conversation"}'::jsonb),
    v_values.channel_session_id,coalesce(v_values.max_steps,10),
    coalesce(v_values.token_budget,50000),coalesce(v_values.cost_budget_cents,50),
    coalesce(v_values.history_message_window,20),coalesce(v_values.history_token_window,8000),
    coalesce(v_values.handoff_keywords,'{}'::text[]),
    coalesce(v_values.handoff_tool_enabled,true),v_values.handoff_legal_enabled,
    v_values.proposal_ai_draft_enabled,v_values.cases_enabled,v_values.split_messages,
    v_values.split_max_chars,v_values.inbound_debounce_ms,v_values.followup,
    v_values.operator_enabled,v_values.operator_model,v_values.operator_tool_ids,
    v_values.pipeline_ids,v_values.knowledge_source_ids,v_values.skill_names,
    coalesce(v_values.image_vision_enabled,true),v_values.reply_min_interval_ms,
    coalesce(v_values.voz_enabled,false),coalesce(v_values.voz_quando,'espelhar'),
    v_values.reserve_provider,v_values.reserve_model,
    'draft',v_values.created_by
  ) returning to_jsonb(ai_agent_versions) into v_row;
  return v_row;
end
$elus_create$;

revoke all on function public.fn_elus_ai_version_create_guarded(uuid,uuid,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.fn_elus_ai_version_create_guarded(uuid,uuid,jsonb,boolean) to service_role;

notify pgrst, 'reload schema';
