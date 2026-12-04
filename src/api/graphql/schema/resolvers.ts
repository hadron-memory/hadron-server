import { utilizationQueries } from './resolvers.utilization.js';
import { teamMetricsQueries } from './resolvers.teamMetrics.js';
import { runTeamSnapshotMutations, runTeamSnapshotQueries } from './resolvers.runTeamSnapshot.js';
import { rateLimitQueries, rateLimitMutations } from './resolvers.rateLimit.js';
import { registerRolePickQueries } from './resolvers.registerRolePick.js';
import { registerRoleCandidateQueries } from './resolvers.registerRoleCandidates.js';
import { actionRegisterIndexFieldResolvers, actionRegisterIndexQueries } from './resolvers.actionRegisterIndex.js';
import { automationPinQueries, automationPinMutations } from './resolvers.automationPin.js';
// GraphQL resolver map — thin assembler.
//
// The implementation was split out of this file (originally ~11k lines) into
// domain modules over three steps:
//   - resolvers.helpers.ts           shared auth/include/AI-config/chat/asset helpers (step 1)
//   - resolvers.types.ts             type-level field resolvers (step 3)
//   - resolvers.query.<domain>.ts    Query resolvers, by domain (step 3)
//   - resolvers.mutation.<domain>.ts Mutation resolvers, by domain (step 2)
//
// This file only imports those slices and spreads them into the resolver map.
// `Context` is re-exported so existing importers (mcp/server.ts + the resolver
// test suite, ~80 files) keep importing it from './resolvers.js' unchanged.
import { passkeyQueries } from './resolvers.passkeys.js';
import { withBranchNodeGuard } from './branchNodeFields.js';
import { withInstallConcealment } from './installMemory.js';
import { withInheritedNodeProjection } from './resolvers.inheritedNode.js';
import { type Context } from './resolvers.helpers.js';
import { prProtocolMutations, prProtocolQueries } from './resolvers.prProtocol.js';
export type { Context };

import { dateTimeScalar } from './dateTimeScalar.js';
import { typeResolvers } from './resolvers.types.js';

import { nodeAuthoringCheckQueries } from './resolvers.nodeAuthoringCheck.js';
import { nodeQueries } from './resolvers.query.node.js';
import { recoveryQueries, recoveryMutations, recoveryFieldResolvers } from './resolvers.recovery.js';
import { skillQueries } from './resolvers.query.skill.js';
import { edgeQueries } from './resolvers.query.edge.js';
import { assetQueries } from './resolvers.query.asset.js';
import { memoryQueries } from './resolvers.query.memory.js';
import { orgQueries } from './resolvers.query.org.js';
import { agentQueries } from './resolvers.query.agent.js';
import { appQueries } from './resolvers.query.app.js';
import { chatQueries } from './resolvers.query.chat.js';
import { sessionQueries } from './resolvers.query.session.js';
import { sessionRecoveryMutations, sessionRecoveryQueries } from './resolvers.sessionRecovery5532.js';
import { slackQueries } from './resolvers.query.slack.js';
import { telegramQueries } from './resolvers.query.telegram.js';
import { mcpQueries } from './resolvers.query.mcp.js';
import { webPollMutations, webPollQueries } from './resolvers.webPoll.js';
import { homeAssistantQueries } from './resolvers.query.homeAssistant.js';
import { resendSenderQueries } from './resolvers.query.resendSender.js';
import { secretChangeQueries, secretChangeMutations } from './resolvers.secretChanges.js';
import { secretMutations, secretQueries } from './resolvers.secret.js';
import {
  impersonationMutations,
  impersonationQueries,
  impersonationTypeResolvers,
} from './resolvers.impersonation.js';
import { dashboardQueries, dashboardMutations } from './resolvers.dashboard.js';

import { nodeMutations } from './resolvers.mutation.node.js';
import { objectQueries, objectMutations } from './resolvers.object.js';
import { appRunMutations, appRunQueries } from './resolvers.appRun.js';
import { meteringMutations, meteringQueries, meteringTypeResolvers } from './resolvers.metering.js';
import { ownerLimitMutations, ownerLimitQueries } from './resolvers.ownerLimits.js';
import { connectionGrantMutations, connectionGrantQueries } from './resolvers.connectionGrant.js';
import { principalGrantMutations, principalGrantQueries } from './resolvers.principalGrant.js';
import { grantFieldResolvers, grantQueries } from './resolvers.grant.js';
import { grantCreateMutations } from './resolvers.grantCreate.js';
import { grantManageMutations, grantManageQueries } from './resolvers.grantManage.js';
import { grantActionParameterResolvers, grantActionQueries } from './resolvers.grantActions.js';
import { grantSigningFieldResolvers, grantSigningMutations, grantSigningQueries } from './resolvers.grantSigning.js';
import { importNodeMutations } from './resolvers.mutation.importNode.js';
import { assetMutations } from './resolvers.mutation.asset.js';
import { memoryMutations } from './resolvers.mutation.memory.js';
import { memoryTransferMutations } from './resolvers.mutation.memoryTransfer.js';
import { appMemoryMutations } from './resolvers.mutation.appMemory.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { agentMutations } from './resolvers.mutation.agent.js';
import { agentCloneMutations } from './resolvers.mutation.agentClone.js';
import { installGrantReportMutations } from './resolvers.installGrantReport5525.js';
import { workerMutations, workerQueries, workerFieldResolvers } from './resolvers.worker.js';
import { agentServedBootPromptQueries, bootPromptPointerFieldResolvers } from './resolvers.bootPromptPointer.js';
import { bootPromptPointerMutations } from './resolvers.mutation.bootPromptPointer.js';
import { orgBootPromptSigningMutations, orgBootPromptSigningQueries } from './resolvers.orgBootPromptSigning.js';
import { compileBootPromptMutations } from './resolvers.mutation.compileBootPrompt.js';
import { teamRoleMutations, teamRoleQueries } from './resolvers.teamRole.js';
import { teamSpecQueries } from './resolvers.teamSpec.js';
import { teamChatMutations, teamChatQueries } from './resolvers.teamChat.js';
import { ownWorkerSessionsMutations } from './resolvers.ownWorkerSessions.js';
import { teamWorkMutations, teamWorkQueries } from './resolvers.teamWork.js';
import { agentTaskMutations, agentTaskQueries, agentTaskFieldResolvers } from './resolvers.agentTask.js';
import { tickerMutations, tickerQueries, tickerFieldResolvers } from './resolvers.ticker.js';
import { modelGroupMutations, modelGroupQueries } from './resolvers.modelGroup.js';
import { agentTickerTemplateFieldResolvers, agentTickerTemplateMutations, agentTickerTemplateQueries } from './resolvers.agentTickerTemplate.js';
import { agentTickerSubscriptionMutations, agentTickerSubscriptionQueries } from './resolvers.agentTickerSubscription.js';
import { deliverySettingsQueries, deliverySettingsMutations } from './resolvers.deliverySettings.js';
import { appPropertiesMutations, appPropertiesTypeResolvers } from './resolvers.appProperties.js';
import { chatbotAiConfigMutations, chatbotAiConfigQueries, chatbotAiConfigTypeResolvers } from './resolvers.chatbotAiConfig.js';
import { wakeMutations, wakeQueries } from './resolvers.wake.js';
import { stopSignalMutations, stopSignalQueries } from './resolvers.stopSignal.js';
import { deliveryBatchMutations, deliveryBatchQueries } from './resolvers.deliveryBatch.js';
import { appKeyScopeMutations, appKeyScopeFieldResolvers, appKeyScopeQueries } from './resolvers.appKeyScope.js';
import { hostOperationMutations, hostOperationQueries, hostOperationFieldResolvers } from './resolvers.hostOperation.js';
import { sessionRestartMutations } from './resolvers.sessionRestart4855.js';
import { hostSweepRunMutations, hostSweepRunQueries } from './resolvers.hostSweepRuns.js';
import { desiredStateMutations, desiredStateQueries, desiredStateWorkerFields } from './resolvers.desiredState.js';
import { hostAssignmentMutations, hostAssignmentQueries, hostAssignmentFieldResolvers } from './resolvers.hostAssignment.js';
import { agentTeamHostMutations, agentTeamHostQueries } from './resolvers.agentTeamHost.js';
import {
  agentTaskAlarmMutations,
  agentTaskAlarmQueries,
  agentTaskAlarmFieldResolvers,
} from './resolvers.agentTaskAlarms.js';
import { agentTaskMatchingQueries, agentTaskMatchingFieldResolvers } from './resolvers.agentTaskMatching.js';
import { accountUsageQueries } from './resolvers.accountUsage.js';
import { reviewQualityQueries } from './resolvers.reviewQuality.js';
import { memoryConfigMutations, memoryConfigQueries, memoryConfigFieldResolvers } from './resolvers.memoryConfig.js';
import { memoryConfigApplyMutations } from './resolvers.memoryConfigApply.js';
import { nodeApprovalFieldResolvers, nodeApprovalMutations, nodeApprovalQueries } from './resolvers.nodeApproval.js';
import { contentValidationReportMutations } from './resolvers.contentValidationReport.js';
import { nodeAttributionFieldResolvers } from './resolvers.nodeAttribution.js';
import { agentExtendedByFieldResolvers } from './resolvers.agentExtendedBy.js';
import { agentOfferReadinessFieldResolvers } from './resolvers.agentOfferReadiness.js';
import { agentClonedFromFieldResolvers } from './resolvers.agentClonedFrom.js';
import { signingFieldResolvers, signingMutations, signingQueries } from './resolvers.signing.js';
import { commentFieldResolvers, commentMutations, commentQueries } from './resolvers.comments.js';
import { questionFieldResolvers, questionMutations, questionQueries } from './resolvers.questions.js';
import { specDocumentQueries } from './resolvers.specDocument.js';
import { retireSpecMutations } from './resolvers.mutation.retireSpec.js';
import {
  specCorpusMintMutations,
  specCorpusMutations,
  specCorpusQueries,
  specCorpusRenumberMutations,
} from './resolvers.specCorpus.js';
import {
  memoryConfigTemplateFieldResolvers,
  memoryConfigTemplateMutations,
  memoryConfigTemplateQueries,
} from './resolvers.memoryConfigTemplate.js';
import { scopeMutations, scopeQueries, scopeFieldResolvers } from './resolvers.scope.js';
import { channelMutations, channelQueries, channelFieldResolvers } from './resolvers.channel.js';
import { registerMutations, registerQueries, registerFieldResolvers, readStateQueries, readStateMutations } from './resolvers.register.js';
import { appMutations } from './resolvers.mutation.app.js';
import { chatMutations } from './resolvers.mutation.chat.js';
import { judgeChatReply, runChatTurn } from '../../../controller/operations/chatTurn.js';
import { sessionMutations } from './resolvers.mutation.session.js';
import { slackMutations } from './resolvers.mutation.slack.js';
import { telegramMutations } from './resolvers.mutation.telegram.js';
import { mcpMutations } from './resolvers.mutation.mcp.js';
import { homeAssistantMutations } from './resolvers.mutation.homeAssistant.js';
import { resendSenderMutations } from './resolvers.mutation.resendSender.js';

export const resolvers = {
  // Issue #205: every date field is declared `DateTime`, so serialization is a
  // property of the schema rather than something each type has to remember.
  DateTime: dateTimeScalar,
  ...typeResolvers,
  ...recoveryFieldResolvers,
  ...impersonationTypeResolvers,
  ...workerFieldResolvers,
  ...agentTaskFieldResolvers,
  ...tickerFieldResolvers,
  AgentTickerTemplate: agentTickerTemplateFieldResolvers.AgentTickerTemplate,
  ...appKeyScopeFieldResolvers,
  ...hostOperationFieldResolvers,
  ...hostAssignmentFieldResolvers,
  // #1706 — alarm wakes and availability. AgentTeamEvent already has a block
  // in agentTaskFieldResolvers; the wakes field joins it rather than replacing it.
  ...agentTaskAlarmFieldResolvers,
  ...agentTaskMatchingFieldResolvers,
  AgentTeamEvent: { ...agentTaskFieldResolvers.AgentTeamEvent, ...agentTaskAlarmFieldResolvers.AgentTeamEvent },
  ...scopeFieldResolvers,
  ...channelFieldResolvers,
  ...registerFieldResolvers,
  // `Agent` already has a block in typeResolvers; the register's field joins
  // it rather than replacing it (a bare spread would clobber the AI-config
  // and relation fields).
  // #3125 S1: the App's properties and their revision.
  App: { ...typeResolvers.App, ...appPropertiesTypeResolvers, ...chatbotAiConfigTypeResolvers },
  Agent: { ...typeResolvers.Agent, ...registerFieldResolvers.Agent, ...agentExtendedByFieldResolvers.Agent, ...agentClonedFromFieldResolvers.Agent, ...agentOfferReadinessFieldResolvers.Agent, ...bootPromptPointerFieldResolvers.Agent, ...agentTickerTemplateFieldResolvers.Agent },
  // #2045: the boot-prompt pointer read fields join the existing blocks.
  AppAgent: { ...typeResolvers.AppAgent, ...bootPromptPointerFieldResolvers.AppAgent },
  Worker: { ...workerFieldResolvers.Worker, ...bootPromptPointerFieldResolvers.Worker, ...desiredStateWorkerFields },
  // Same for Memory: the config field joins the existing type block (#1325).
  Memory: { ...typeResolvers.Memory, ...memoryConfigFieldResolvers.Memory },
  // #1591: approval status joins the existing Node block; #1610 the
  // Worker / Agent attribution with it.
  // #1885: an inherited node shows its content and nothing of the base
  // tenant's records (resolvers.inheritedNode.ts).
  // #2064: a non-participant's install-memory write response reads empty (installMemory.ts).
  Node: withInstallConcealment(withBranchNodeGuard(withInheritedNodeProjection({ ...typeResolvers.Node, ...nodeApprovalFieldResolvers.Node, ...nodeAttributionFieldResolvers.Node, ...commentFieldResolvers.Node, ...signingFieldResolvers.Node }))),
  // #1632: signing requests and signatures.
  CreditBalance: meteringTypeResolvers.CreditBalance,
  SigningRequest: signingFieldResolvers.SigningRequest,
  NodeSignature: signingFieldResolvers.NodeSignature,
  GrantSigningRequest: grantSigningFieldResolvers.GrantSigningRequest,
  GrantSigningSelection: grantSigningFieldResolvers.GrantSigningSelection,
  Grant: grantFieldResolvers.Grant,
  // #3669: the register index entry's deprecated actionUrn alias.
  ActionRegisterIndexEntry: actionRegisterIndexFieldResolvers.ActionRegisterIndexEntry,
  GrantActionParameter: grantActionParameterResolvers,
  GrantSignature: grantFieldResolvers.GrantSignature,
  Comment: commentFieldResolvers.Comment,
  Question: questionFieldResolvers.Question,
  QuestionLog: questionFieldResolvers.QuestionLog,
  UnresolvedFeedback: commentFieldResolvers.UnresolvedFeedback,
  GraphNode: commentFieldResolvers.GraphNode,
  NodeRevision: { ...typeResolvers.NodeRevision, ...nodeAttributionFieldResolvers.NodeRevision },
  // #1151: edge attribution, gated on the edge's own memory.
  Edge: { ...typeResolvers.Edge, ...nodeAttributionFieldResolvers.Edge },
  NodeApproval: nodeApprovalFieldResolvers.NodeApproval,
  NodeMintStatus: nodeApprovalFieldResolvers.NodeMintStatus,
  MemoryConfig: memoryConfigFieldResolvers.MemoryConfig,
  MemoryConfigDefaultSkip: memoryConfigFieldResolvers.MemoryConfigDefaultSkip,
  NodeRoleRule: memoryConfigFieldResolvers.NodeRoleRule,
  MemoryConfigTemplate: memoryConfigTemplateFieldResolvers.MemoryConfigTemplate,
  MemoryConfigTemplateRule: memoryConfigTemplateFieldResolvers.MemoryConfigTemplateRule,
  Query: {
    ...chatbotAiConfigQueries,
    ...passkeyQueries,
    ...recoveryQueries,
    ...nodeQueries,
    ...nodeAuthoringCheckQueries,
    ...specCorpusQueries,
    ...specDocumentQueries,
    ...nodeApprovalQueries,
    ...signingQueries,
    ...commentQueries,
    ...questionQueries,
    ...skillQueries,
    ...objectQueries,
    ...edgeQueries,
    ...assetQueries,
    ...memoryQueries,
    ...orgQueries,
    ...agentQueries,
    ...agentServedBootPromptQueries,
    ...orgBootPromptSigningQueries,
    ...appQueries,
    ...appKeyScopeQueries,
    ...chatQueries,
    ...teamChatQueries,
    ...teamWorkQueries,
    ...agentTaskQueries,
    ...prProtocolQueries,
    ...tickerQueries,
    ...agentTickerTemplateQueries,
    ...agentTickerSubscriptionQueries,
    ...modelGroupQueries,
    ...deliverySettingsQueries,
    ...wakeQueries,
    ...stopSignalQueries,
    ...deliveryBatchQueries,
    ...hostOperationQueries,
    ...desiredStateQueries,
    ...hostSweepRunQueries,
    ...hostAssignmentQueries,
    ...agentTeamHostQueries,
    ...agentTaskAlarmQueries,
    ...agentTaskMatchingQueries,
    ...accountUsageQueries,
    ...reviewQualityQueries,
    ...utilizationQueries,
    ...teamMetricsQueries,
    ...registerRoleCandidateQueries,
    ...registerRolePickQueries,
    ...actionRegisterIndexQueries,
    ...memoryConfigQueries,
    ...memoryConfigTemplateQueries,
    ...scopeQueries,
    ...channelQueries,
    ...registerQueries,
    ...readStateQueries,
    ...workerQueries,
    ...teamRoleQueries,
    ...teamSpecQueries,
    ...sessionQueries,
    ...sessionRecoveryQueries,
    ...slackQueries,
    ...telegramQueries,
    ...mcpQueries,
    ...webPollQueries,
    ...homeAssistantQueries,
    ...resendSenderQueries,
    ...secretQueries,
    ...secretChangeQueries,
    ...dashboardQueries,
    ...appRunQueries,
    ...automationPinQueries,
    ...runTeamSnapshotQueries,
    ...connectionGrantQueries,
    ...principalGrantQueries,
    ...grantQueries,
    ...grantManageQueries,
    ...grantActionQueries,
    ...grantSigningQueries,
    ...meteringQueries,
    ...ownerLimitQueries,
    ...rateLimitQueries,
    ...impersonationQueries,
  },
  Mutation: {
    ...recoveryMutations,
    ...nodeMutations,
    ...objectMutations,
    ...dashboardMutations,
    ...appRunMutations,
    ...automationPinMutations,
    ...meteringMutations,
    ...ownerLimitMutations,
    ...rateLimitMutations,
    ...connectionGrantMutations,
    ...principalGrantMutations,
    ...importNodeMutations,
    ...assetMutations,
    ...memoryMutations,
    ...memoryTransferMutations,
    ...appMemoryMutations,
    ...orgMutations,
    ...agentMutations,
    ...agentCloneMutations,
    ...installGrantReportMutations,
    ...workerMutations,
    ...bootPromptPointerMutations,
    ...orgBootPromptSigningMutations,
    ...compileBootPromptMutations,
    ...teamRoleMutations,
    ...teamChatMutations,
    ...ownWorkerSessionsMutations,
    ...teamWorkMutations,
    ...agentTaskMutations,
    ...prProtocolMutations,
    ...tickerMutations,
    ...agentTickerTemplateMutations,
    ...agentTickerSubscriptionMutations,
    ...modelGroupMutations,
    ...deliverySettingsMutations,
    ...appPropertiesMutations,
    ...chatbotAiConfigMutations,
    ...runTeamSnapshotMutations,
    ...stopSignalMutations,
    ...wakeMutations,
    ...deliveryBatchMutations,
    ...appKeyScopeMutations,
    ...hostOperationMutations,
    ...sessionRestartMutations,
    ...desiredStateMutations,
    ...hostSweepRunMutations,
    ...hostAssignmentMutations,
    ...agentTeamHostMutations,
    ...agentTaskAlarmMutations,
    ...memoryConfigMutations,
    ...memoryConfigTemplateMutations,
    ...memoryConfigApplyMutations,
    ...specCorpusMutations,
    ...retireSpecMutations,
    ...specCorpusRenumberMutations,
    ...specCorpusMintMutations,
    ...nodeApprovalMutations,
    ...contentValidationReportMutations,
    ...signingMutations,
    ...grantSigningMutations,
    ...grantCreateMutations,
    ...grantManageMutations,
    ...commentMutations,
    ...questionMutations,
    ...scopeMutations,
    ...channelMutations,
    ...registerMutations,
    ...readStateMutations,
    ...appMutations,
    ...chatMutations,
    // #1418: the server-owned chat turn and judge (src/controller/operations/chatTurn.ts).
    runChatTurn: (_: unknown, args: { chatId: string; userMessage: string; clientKey: string }, ctx: Context) => runChatTurn(ctx, args),
    judgeChatReply: (_: unknown, args: { chatId: string; messageId: string; criterion: string; clientKey: string }, ctx: Context) => judgeChatReply(ctx, args),
    ...sessionMutations,
    ...sessionRecoveryMutations,
    ...slackMutations,
    ...telegramMutations,
    ...mcpMutations,
    ...webPollMutations,
    ...homeAssistantMutations,
    ...resendSenderMutations,
    ...secretMutations,
    ...secretChangeMutations,
    ...impersonationMutations,
  },
};
