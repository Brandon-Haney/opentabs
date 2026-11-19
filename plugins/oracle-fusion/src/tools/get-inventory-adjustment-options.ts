import { defineTool } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import { readAdjustmentOptions } from '../inventory-adjustment.js';
import type { StatusReporter } from '../operation-queue.js';

export const getInventoryAdjustmentOptions = defineTool({
  name: 'get_inventory_adjustment_options',
  displayName: 'Get Inventory Adjustment Options',
  description:
    'List what Inventory Adjustment, in Inventory Management, takes in an inventory organization: every ' +
    'transaction type, what each one asks for beside its lines (an account alias as its source, a free-text ' +
    'source, a general ledger account), the account aliases, and the segments of an account. Each ' +
    'organization defines its own types and aliases, so read them here and pass them to ' +
    'create_inventory_adjustment exactly as listed. Choosing each type takes a round trip, so this takes some ' +
    'seconds. Opens a form in a background session and leaves without submitting it. The organization must be ' +
    'the one Fusion has selected for the work area.',
  summary: 'List transaction types and account aliases for inventory adjustments',
  icon: 'list-checks',
  group: 'Inventory',
  input: z.object({
    organization: z
      .string()
      .min(1)
      .describe('Inventory organization code (e.g., "GA0081"); must be the one Fusion has selected'),
  }),
  output: z.object({
    organization: z.string().describe('Organization the options were read in'),
    transaction_types: z
      .array(
        z.object({
          name: z.string().describe('Transaction type, as create_inventory_adjustment takes it'),
          description: z.string().describe('Description Fusion shows for the type'),
          usable: z
            .boolean()
            .describe('Whether create_inventory_adjustment can enter the type; see note when it cannot'),
          source: z
            .enum(['account_alias', 'text', 'none'])
            .describe(
              'What the type takes as its source: account_alias, one of account_aliases (required); text, an ' +
                'optional note; none, nothing',
            ),
          takes_account: z
            .boolean()
            .describe('Whether the type takes a general ledger account, given as account_segments describe'),
          note: z.string().describe('Why the type is not usable; empty when it is'),
        }),
      )
      .describe('Every transaction type the form lists, in the order Fusion lists them'),
    account_aliases: z
      .array(z.string())
      .describe('Account aliases a type whose source is account_alias takes; each also decides the account'),
    account_segments: z
      .array(z.string())
      .describe('Segments of a general ledger account, in order; empty when no type takes an account'),
  }),
  handle: async (params, context) => {
    const report: StatusReporter = message => context?.reportProgress({ message });
    const options = await readAdjustmentOptions(params.organization.trim(), report);
    return {
      organization: options.organization,
      transaction_types: options.types.map(type => ({
        name: type.name,
        description: type.description,
        usable: type.usable,
        source: type.source,
        takes_account: type.account,
        note: type.note,
      })),
      account_aliases: options.accountAliases,
      account_segments: options.accountSegments,
    };
  },
});
