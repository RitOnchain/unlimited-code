import type { ToolKind } from '../../contracts';
import { schemaOf } from '../args';
import type { Param, Tool } from './types';

export interface ToolInit extends Omit<Tool, 'spec'> {
  name: string;
  description: string;
  kind: ToolKind;
  params: Param[];
}

/** Builds a tool whose JSON Schema comes from the same parameter list that reads the model's arguments. */
export function defineTool(init: ToolInit): Tool {
  const { name, description, ...rest } = init;
  return { ...rest, spec: { name, description, parameters: schemaOf(init.params) } };
}
