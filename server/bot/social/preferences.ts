import { readSocialView, socialScope } from './state.js';

// Explicit member settings win. A learned preference remains scoped to this conversation.
export function effectivePreferences(db:any,event:any) {
  const user=(db.users||[]).find(u=>String(u.groupId)===String(event.groupId)&&String(u.userId)===String(event.userId));
  const view=db.settings.socialV2Enabled?readSocialView(db,socialScope(event),String(event.userId)):null;
  return {
    names:user?.customName?[user.customName]:view?.preferredNames||[],
    style:user?.customStyle||view?.style||'',
    nameSource:user?.customName?'member':view?.preferredNames?.length?'social':'default',
    styleSource:user?.customStyle?'member':view?.style?'social':'default',
  };
}
