import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';

import type { ProxyFlowNode, SubnetFlowNode } from './toFlowGraph';

const handleClass = '!h-1.5 !w-1.5 !border-0 !bg-border';

const TONE = {
  subnet: 'border-slate-500/40 text-slate-500',
  proxy: 'border-violet-500/40 text-violet-500',
} as const;

/**
 * The two pieces of infrastructure a topology is made of but that are not
 * machines: the /24 a host was inferred to sit on, and the proxy egress it
 * reaches the world through. Both are read-only, so neither is selectable.
 */
export function InfraNode({ data }: NodeProps<SubnetFlowNode | ProxyFlowNode>) {
  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind={data.kind}
      className={`flex h-full w-full items-center justify-center rounded-full border border-dashed bg-background/60 px-2 ${
        TONE[data.kind]
      }`}
    >
      <Handle type="target" position={Position.Top} className={handleClass} />
      <span className="truncate font-mono text-[10px]">{data.label}</span>
      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

export default InfraNode;
