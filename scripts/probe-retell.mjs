import Retell from 'retell-sdk';
import { readConfig } from '../dist/config.js';

async function main() {
  const config = readConfig({ DATABASE_URL: 'unused-by-probe', ...process.env });
  if (!config.RETELL_API_KEY || !config.SIP_FROM_NUMBER || !Object.keys(config.RETELL_AGENT_PROFILES).length) {
    throw new Error('Set RETELL_API_KEY, SIP_FROM_NUMBER and RETELL_AGENT_PROFILES for the read-only Retell probe.');
  }
  const client = new Retell({ apiKey: config.RETELL_API_KEY, maxRetries: 0, timeout: 5000 });
  const phone = await client.phoneNumber.retrieve(config.SIP_FROM_NUMBER);
  const outboundSip = phone.sip_outbound_trunk_config;
  if (phone.phone_number_type !== 'custom' || !outboundSip?.termination_uri) {
    throw new Error('The caller ID is missing a custom outbound SIP route in Retell.');
  }
  const agents = [];
  for (const [profile, { id, version }] of Object.entries(config.RETELL_AGENT_PROFILES)) {
    const agent = await client.agent.retrieve(id, { version });
    const actualLanguages = Array.isArray(agent.language) ? agent.language : [agent.language];
    const expectedLanguages = profile.split(',');
    const expectedLanguageSet = JSON.stringify([...expectedLanguages].sort());
    const actualLanguageSet = JSON.stringify([...actualLanguages].sort());
    if (agent.version !== version || !agent.is_published || expectedLanguageSet !== actualLanguageSet) {
      throw new Error('A pinned Retell profile is unpublished or differs from its configured version or language policy.');
    }
    agents.push({ profile, version, responseEngine: agent.response_engine.type, sttMode: agent.stt_mode,
      asrProvider: agent.custom_stt_config?.provider, storage: agent.data_storage_setting, webhookConfigured: Boolean(agent.webhook_url) });
  }
  console.log(JSON.stringify({ customOutboundSip: true, transport: outboundSip.transport,
    publishedProfiles: agents }, null, 2));
}

main().catch(error => {
  if (error instanceof Retell.APIError) console.error(`Retell read-only probe returned HTTP ${error.status ?? 'unavailable'}`);
  else console.error(error instanceof Error ? error.message : 'Retell probe failed');
  process.exitCode = 1;
});
