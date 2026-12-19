import { CHAT_LIMIT_MAXIMUMS } from '../../../../modules/platform/lib/chatTurnLimits.js';
// The hooks between modules are registered with the resolver map, the one way a request reaches a door that runs one (#6153).
import '../../../hooks.js';
import { utilizationQueries } from '../../../../modules/team/api/graphql/schema/resolvers.utilization.js';
import { teamMetricsQueries } from '../../../../modules/team/api/graphql/schema/resolvers.teamMetrics.js';
import { runTeamSnapshotMutations, runTeamSnapshotQueries } from '../../../../modules/proj/api/graphql/schema/resolvers.runTeamSnapshot.js';
import { registerRolePickQueries } from '../../../../modules/team/api/graphql/schema/resolvers.registerRolePick.js';
import { registerRoleCandidateQueries } from '../../../../modules/team/api/graphql/schema/resolvers.registerRoleCandidates.js';
import { actionRegisterIndexFieldResolvers, actionRegisterIndexQueries } from '../../../../modules/team/api/graphql/schema/resolvers.actionRegisterIndex.js';
import { automationPinQueries, automationPinMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.automationPin.js';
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
import { withBranchNodeGuard } from '../../../../modules/core/api/graphql/schema/branchNodeFields.js';
import { withInstallConcealment } from '../../../../modules/core/api/graphql/schema/installConcealment.js';
import { withInheritedNodeProjection } from '../../../../modules/platform/api/graphql/schema/resolvers.inheritedNode.js';
import { type Context } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { prProtocolMutations, prProtocolQueries } from '../../../../modules/proj/api/graphql/schema/resolvers.prProtocol.js';
export type { Context };

import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { typeResolvers } from './resolvers.types.js';
import { moduleManifests } from '../../../modules.js';

// #6153: auth is reached through its manifest. Its map holds the resolvers of its own types, queries and mutations.
const auth = moduleManifests.auth.graphql.resolvers;

import { nodeAuthoringCheckQueries } from '../../../../modules/core/api/graphql/schema/resolvers.nodeAuthoringCheck.js';
import { nodeQueries } from '../../../../modules/core/api/graphql/schema/resolvers.query.node.js';
import { matchPathsQueries } from '../../../../modules/core/api/graphql/schema/resolvers.query.matchPaths.js';
import { recoveryQueries, recoveryMutations, recoveryFieldResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.recovery.js';
import { skillQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.skill.js';
import { edgeQueries } from '../../../../modules/core/api/graphql/schema/resolvers.query.edge.js';
import { assetQueries } from '../../../../modules/core/api/graphql/schema/resolvers.query.asset.js';
import { memoryQueries } from '../../../../modules/core/api/graphql/schema/resolvers.query.memory.js';
import { installMemoryQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.installMemory.js';
import { effectiveAccessQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.effectiveAccess.js';
import { globalSearchQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.globalSearch.js';
import { agentQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.agent.js';
import { appQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.app.js';
import { serverInfoQueries } from './resolvers.serverInfo.js';
import { chatQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.chat.js';
import { sessionQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.session.js';
import { sessionRecoveryMutations, sessionRecoveryQueries } from '../../../../modules/team/api/graphql/schema/resolvers.sessionRecovery5532.js';
import { slackQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.slack.js';
import { telegramQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.telegram.js';
import { mcpQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.mcp.js';
import { webPollMutations, webPollQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.webPoll.js';
import { homeAssistantQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.homeAssistant.js';
import { resendSenderQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.resendSender.js';
import { secretChangeQueries, secretChangeMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.secretChanges.js';
import { piiAccessMutations, piiAccessQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.piiAccess.js';
import { secretMutations, secretQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.secret.js';
import { dashboardQueries, dashboardMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.dashboard.js';

import { nodeMutations } from '../../../../modules/core/api/graphql/schema/resolvers.mutation.node.js';
import { objectQueries, objectMutations } from '../../../../modules/core/api/graphql/schema/resolvers.object.js';
import { appRunMutations, appRunQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { meteringMutations, meteringQueries, meteringTypeResolvers } from '../../../../modules/billing/api/graphql/schema/resolvers.metering.js';
import { connectionGrantMutations, connectionGrantQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.connectionGrant.js';
import { grantFieldResolvers, grantQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.grant.js';
import { grantCreateMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.grantCreate.js';
import { grantManageMutations, grantManageQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.grantManage.js';
import { grantUseMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.grantUse.js';
import { grantActionParameterResolvers, grantActionQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.grantActions.js';
import { grantSigningFieldResolvers, grantSigningMutations, grantSigningQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.grantSigning.js';
import { importNodeMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.importNode.js';
import { assetMutations } from '../../../../modules/core/api/graphql/schema/resolvers.mutation.asset.js';
import { memoryMutations } from '../../../../modules/core/api/graphql/schema/resolvers.mutation.memory.js';
import { memoryTransferMutations } from '../../../../modules/core/api/graphql/schema/resolvers.mutation.memoryTransfer.js';
import { appMemoryMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.appMemory.js';
import { agentMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.agent.js';
import { agentCloneMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.agentClone.js';
import { installGrantReportMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.installGrantReport5525.js';
import { workerMutations, workerQueries, workerFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.worker.js';
import { agentServedBootPromptQueries, bootPromptPointerFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.bootPromptPointer.js';
import { bootPromptPointerMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.bootPromptPointer.js';
import { orgBootPromptSigningMutations, orgBootPromptSigningQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.orgBootPromptSigning.js';
import { compileBootPromptMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.compileBootPrompt.js';
import { teamRoleMutations, teamRoleQueries } from '../../../../modules/team/api/graphql/schema/resolvers.teamRole.js';
import { teamSpecQueries } from '../../../../modules/team/api/graphql/schema/resolvers.teamSpec.js';
import { teamChatMutations, teamChatQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.teamChat.js';
import { ownWorkerSessionsMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.ownWorkerSessions.js';
import { teamWorkMutations, teamWorkQueries } from '../../../../modules/team/api/graphql/schema/resolvers.teamWork.js';
import { workerHistoryQueries } from '../../../../modules/team/api/graphql/schema/resolvers.workerHistoryCounts.js';
import { agentTaskMutations, agentTaskQueries, agentTaskFieldResolvers } from '../../../../modules/proj/api/graphql/schema/resolvers.agentTask.js';
import { tickerMutations, tickerQueries, tickerFieldResolvers } from '../../../../modules/team/api/graphql/schema/resolvers.ticker.js';
import { modelGroupMutations, modelGroupQueries } from '../../../../modules/proj/api/graphql/schema/resolvers.modelGroup.js';
import { agentTickerTemplateFieldResolvers, agentTickerTemplateMutations, agentTickerTemplateQueries } from '../../../../modules/team/api/graphql/schema/resolvers.agentTickerTemplate.js';
import { agentTickerSubscriptionMutations, agentTickerSubscriptionQueries } from '../../../../modules/team/api/graphql/schema/resolvers.agentTickerSubscription.js';
import { agentPurgeMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.agentPurge.js';
import { deliverySettingsQueries, deliverySettingsMutations } from '../../../../modules/team/api/graphql/schema/resolvers.deliverySettings.js';
import { appPropertiesMutations, appPropertiesTypeResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.appProperties.js';
import { chatbotAiConfigMutations, chatbotAiConfigQueries, chatbotAiConfigTypeResolvers } from '../../../../modules/chatbot/api/graphql/schema/resolvers.chatbotAiConfig.js';
import { wakeMutations, wakeQueries } from '../../../../modules/team/api/graphql/schema/resolvers.wake.js';
import { stopSignalMutations, stopSignalQueries } from '../../../../modules/team/api/graphql/schema/resolvers.stopSignal.js';
import { deliveryBatchMutations, deliveryBatchQueries } from '../../../../modules/team/api/graphql/schema/resolvers.deliveryBatch.js';
import { appKeyScopeMutations, appKeyScopeFieldResolvers, appKeyScopeQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.appKeyScope.js';
import { hostOperationMutations, hostOperationQueries, hostOperationFieldResolvers } from '../../../../modules/team/api/graphql/schema/resolvers.hostOperation.js';
import { sessionRestartMutations } from '../../../../modules/team/api/graphql/schema/resolvers.sessionRestart4855.js';
import { hostSweepRunMutations, hostSweepRunQueries } from '../../../../modules/team/api/graphql/schema/resolvers.hostSweepRuns.js';
import { desiredStateMutations, desiredStateQueries, desiredStateWorkerFields } from '../../../../modules/team/api/graphql/schema/resolvers.desiredState.js';
import { accountLoginMutations, accountLoginQueries } from '../../../../modules/team/api/graphql/schema/resolvers.accountLogin.js';
import { hostAssignmentMutations, hostAssignmentQueries, hostAssignmentFieldResolvers } from '../../../../modules/team/api/graphql/schema/resolvers.hostAssignment.js';
import { agentTeamHostMutations, agentTeamHostQueries } from '../../../../modules/team/api/graphql/schema/resolvers.agentTeamHost.js';
import {
  agentTaskAlarmMutations,
  agentTaskAlarmQueries,
  agentTaskAlarmFieldResolvers,
} from '../../../../modules/proj/api/graphql/schema/resolvers.agentTaskAlarms.js';
import { agentTaskMatchPreviewQueries } from '../../../../modules/proj/api/graphql/schema/resolvers.agentTaskMatchPreview.js';
import { agentTaskMatchingQueries, agentTaskMatchingFieldResolvers } from '../../../../modules/proj/api/graphql/schema/resolvers.agentTaskMatching.js';
import { accountUsageQueries } from '../../../../modules/team/api/graphql/schema/resolvers.accountUsage.js';
import { usageQueries } from '../../../../modules/analytics/api/graphql/schema/resolvers.query.usage.js';
import { runNodeQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.runNode.js';
import { compiledPromptQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.compiledPrompt.js';
import { appMemoryQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.appMemory.js';
import { appNodeQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.query.appNodes.js';
import { agentMemoryMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.agentMemory.js';
import { agentAssetQueries, agentAssetMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.agentAsset.js';
import { googleDocMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.googleDoc.js';
import { gitMirrorMutations } from '../../../../tools/gh/api/graphql/schema/resolvers.mutation.gitMirror.js';
import { reviewQualityQueries } from '../../../../modules/proj/api/graphql/schema/resolvers.reviewQuality.js';
import { memoryVectorIndexFieldResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.memoryVectorIndex.js';
import { memoryConfigMutations, memoryConfigQueries, memoryConfigFieldResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.memoryConfig.js';
import { memoryConfigApplyMutations } from '../../../../modules/core/api/graphql/schema/resolvers.memoryConfigApply.js';
import { nodeApprovalFieldResolvers, nodeApprovalQueries } from '../../../../modules/core/api/graphql/schema/resolvers.nodeApproval.js';
import { nodeApprovalMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.nodeApproval.js';
import { contentValidationReportMutations } from '../../../../modules/core/api/graphql/schema/resolvers.contentValidationReport.js';
import { nodeAttributionFieldResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.nodeAttribution.js';
import { agentExtendedByFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.agentExtendedBy.js';
import { agentOfferReadinessFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.agentOfferReadiness.js';
import { agentClonedFromFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.agentClonedFrom.js';
import { signingFieldResolvers, signingMutations, signingQueries } from '../../../../modules/core/api/graphql/schema/resolvers.signing.js';
import { commentFieldResolvers, commentMutations, commentQueries } from '../../../../modules/core/api/graphql/schema/resolvers.comments.js';
import { questionFieldResolvers, questionMutations, questionQueries } from '../../../../modules/platform/api/graphql/schema/resolvers.questions.js';
import { specDocumentQueries } from '../../../../modules/specs/api/graphql/schema/resolvers.specDocument.js';
import { retireSpecMutations } from '../../../../modules/specs/api/graphql/schema/resolvers.mutation.retireSpec.js';
import { searchReplaceSpecMutations } from '../../../../modules/specs/api/graphql/schema/resolvers.searchReplaceSpec.js';
import {
  specCorpusMutations,
  specCorpusQueries,
  specCorpusRenumberMutations,
} from '../../../../modules/specs/api/graphql/schema/resolvers.specCorpus.js';
import {
  memoryConfigTemplateFieldResolvers,
  memoryConfigTemplateMutations,
  memoryConfigTemplateQueries,
} from '../../../../modules/core/api/graphql/schema/resolvers.memoryConfigTemplate.js';
import { scopeMutations, scopeQueries, scopeFieldResolvers } from '../../../../modules/core/api/graphql/schema/resolvers.scope.js';
import { channelMutations, channelQueries, channelFieldResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.channel.js';
import { registerMutations, registerQueries, registerFieldResolvers, readStateQueries, readStateMutations } from '../../../../modules/team/api/graphql/schema/resolvers.register.js';
import { appMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.app.js';
import { chatMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.chat.js';
import { judgeChatReply, runChatTurn } from '../../../../modules/platform/controller/operations/chatTurn.js';
import { sessionMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.session.js';
import { slackMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.slack.js';
import { telegramMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.telegram.js';
import { mcpMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.mcp.js';
import { homeAssistantMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.homeAssistant.js';
import { resendSenderMutations } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.resendSender.js';

export const resolvers = {
  // Issue #205: every date field is declared `DateTime`, so serialization is a
  // property of the schema rather than something each type has to remember.
  DateTime: dateTimeScalar,
  // auth's types first: User and Organization in typeResolvers hold auth's fields and add the ones that point to
  // the modules above; Query and Mutation below do the same for the root fields.
  ...auth,
  ...typeResolvers,
  ...recoveryFieldResolvers,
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
  Memory: { ...typeResolvers.Memory, ...memoryConfigFieldResolvers.Memory, ...memoryVectorIndexFieldResolvers.Memory },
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
  MemoryConfig: memoryConfigFieldResolvers.MemoryConfig,
  MemoryConfigDefaultSkip: memoryConfigFieldResolvers.MemoryConfigDefaultSkip,
  NodeRoleRule: memoryConfigFieldResolvers.NodeRoleRule,
  MemoryConfigTemplate: memoryConfigTemplateFieldResolvers.MemoryConfigTemplate,
  MemoryConfigTemplateRule: memoryConfigTemplateFieldResolvers.MemoryConfigTemplateRule,
  Query: {
    chatTurnLimitMaximums: async () => CHAT_LIMIT_MAXIMUMS,
    ...auth.Query,
    ...accountLoginQueries,
    ...chatbotAiConfigQueries,
    ...recoveryQueries,
    ...nodeQueries,
    ...matchPathsQueries,
    ...runNodeQueries,
    ...compiledPromptQueries,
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
    ...agentAssetQueries,
    ...memoryQueries,
    ...installMemoryQueries,
    ...appMemoryQueries,
    ...appNodeQueries,
    ...usageQueries,
    ...effectiveAccessQueries,
    ...globalSearchQueries,
    ...agentQueries,
    ...agentServedBootPromptQueries,
    ...orgBootPromptSigningQueries,
    ...serverInfoQueries,
    ...appQueries,
    ...appKeyScopeQueries,
    ...chatQueries,
    ...teamChatQueries,
    ...teamWorkQueries,
    ...workerHistoryQueries,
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
    ...agentTaskMatchPreviewQueries,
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
    ...piiAccessQueries,
    ...secretChangeQueries,
    ...dashboardQueries,
    ...appRunQueries,
    ...automationPinQueries,
    ...runTeamSnapshotQueries,
    ...connectionGrantQueries,
    ...grantQueries,
    ...grantManageQueries,
    ...grantActionQueries,
    ...grantSigningQueries,
    ...meteringQueries,
  },
  Mutation: {
    ...auth.Mutation,
    ...recoveryMutations,
    ...nodeMutations,
    ...googleDocMutations,
    ...objectMutations,
    ...dashboardMutations,
    ...appRunMutations,
    ...automationPinMutations,
    ...meteringMutations,
    ...connectionGrantMutations,
    ...importNodeMutations,
    ...assetMutations,
    ...agentAssetMutations,
    ...memoryMutations,
    ...agentMemoryMutations,
    ...gitMirrorMutations,
    ...memoryTransferMutations,
    ...appMemoryMutations,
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
    ...agentPurgeMutations,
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
    ...accountLoginMutations,
    ...agentTeamHostMutations,
    ...agentTaskAlarmMutations,
    ...memoryConfigMutations,
    ...memoryConfigTemplateMutations,
    ...memoryConfigApplyMutations,
    ...specCorpusMutations,
    ...retireSpecMutations,
    ...searchReplaceSpecMutations,
    ...specCorpusRenumberMutations,
    ...nodeApprovalMutations,
    ...contentValidationReportMutations,
    ...signingMutations,
    ...grantSigningMutations,
    ...grantCreateMutations,
    ...grantManageMutations,
    ...grantUseMutations,
    ...commentMutations,
    ...questionMutations,
    ...scopeMutations,
    ...channelMutations,
    ...registerMutations,
    ...readStateMutations,
    ...appMutations,
    ...chatMutations,
    // #1418: the server-owned chat turn and judge (src/modules/platform/controller/operations/chatTurn.ts).
    runChatTurn: (_: unknown, args: { chatId: string; userMessage?: string | null; clientKey: string; aiConfigChoice?: string | null }, ctx: Context) => runChatTurn(ctx, args),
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
    ...piiAccessMutations,
    ...secretChangeMutations,
  },
};
