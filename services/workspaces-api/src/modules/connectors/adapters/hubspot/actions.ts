// WS-CONNECTORS-SDK — HubSpot connector action (full SDK passthrough).
//
// One passthrough tool dispatches any @hubspot/api-client method, so the whole
// HubSpot CRM API (developers.hubspot.com/docs/api) is reachable. Create/update/
// search take a single object → use `params`; methods with a leading id/limit
// (getById, getPage) take positional `args`.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getHubspotClient } from './client';

export const hubspotApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'hubspot',
  description:
    'Call ANY HubSpot CRM API method via @hubspot/api-client. `method` is the client path — e.g. ' +
    '"crm.contacts.basicApi.create", "crm.contacts.basicApi.getById", "crm.contacts.basicApi.update", ' +
    '"crm.contacts.searchApi.doSearch", "crm.companies.basicApi.create", "crm.deals.basicApi.update", ' +
    '"crm.tickets.basicApi.create", "crm.objects.basicApi.getPage", "crm.pipelines.pipelinesApi.getAll". ' +
    'Create/update/search take one object → use `params` (e.g. {properties:{…}}). Methods that lead with an ' +
    'id or pagination (getById, getPage) take positional `args`. Examples — create contact: ' +
    '{method:"crm.contacts.basicApi.create", params:{properties:{email:"a@b.com", firstname:"Ada"}}}; ' +
    'get by id: {method:"crm.contacts.basicApi.getById", args:["12345"]}; ' +
    'search: {method:"crm.contacts.searchApi.doSearch", params:{filterGroups:[{filters:[{propertyName:"email", operator:"EQ", value:"a@b.com"}]}]}}. ' +
    'Reference: developers.hubspot.com/docs/api.',
  getClient: (ctx) => getHubspotClient(ctx),
});

export const hubspotActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  hubspotApiAction as ConnectorActionDefinition,
]);
