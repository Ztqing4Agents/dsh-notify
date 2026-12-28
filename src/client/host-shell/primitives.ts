/**
 * The single host-primitives exit of the client half.
 *
 * Every business file imports the host UI primitives from here, so
 * `@deepseek-ai/dsh-client-ui-primitives/client` appears in exactly one runtime module
 * and one ambient declaration file. The re-export list is the whitelist the build and
 * the static checks read. Only primitives this plugin actually renders are exported.
 */
export {
  Button,
  Input,
  SegmentedControl,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client';

/** The host primitive names this plugin is allowed to use, in a stable order. */
export const PRIMITIVE_NAMES: readonly string[] = Object.freeze([
  'Button',
  'Input',
  'SegmentedControl',
  'Switch',
]);
