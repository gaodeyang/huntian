/**
 * Create Group Sub-Panel
 * Panel for creating new groups within the host details
 */
import { FolderPlus,Plus } from 'lucide-react';
import React from 'react';
import { useI18n } from '../../application/i18n/I18nProvider';
import { AsidePanel,AsidePanelContent,type AsidePanelLayout,type AsidePanelResizeProps } from '../ui/aside-panel';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Input } from '../ui/input';

export interface CreateGroupPanelProps {
    newGroupName: string;
    setNewGroupName: (name: string) => void;
    newGroupParent: string;
    setNewGroupParent: (parent: string) => void;
    groups: string[];
    onSave: () => void;
    onBack: () => void;
    onCancel: () => void;
    layout?: AsidePanelLayout;
}

export type CreateGroupPanelPropsWithResize = CreateGroupPanelProps & AsidePanelResizeProps;

export const CreateGroupPanel: React.FC<CreateGroupPanelPropsWithResize> = ({
    newGroupName,
    setNewGroupName,
    newGroupParent,
    setNewGroupParent,
    groups,
    onSave,
    onBack,
    onCancel,
    layout = 'overlay',
    resizable,
    persistWidthStorageKey,
    resizeAriaLabel,
}) => {
    const { t } = useI18n();
    return (
        <AsidePanel
            open={true}
            onClose={onCancel}
            title={t('hostDetails.group.title')}
            showBackButton={true}
            onBack={onBack}
            layout={layout}
            resizable={resizable}
            persistWidthStorageKey={persistWidthStorageKey}
            resizeAriaLabel={resizeAriaLabel}
            actions={
                <Button size="sm" onClick={onSave} disabled={!newGroupName.trim()}>
                    {t('common.save')}
                </Button>
            }
        >
            <AsidePanelContent>
                <Card className="p-3 space-y-3 bg-card border-border/80">
                    <p className="text-xs font-semibold">{t('hostDetails.group.general')}</p>
                    <div className="flex items-center gap-2">
                        <div className="h-10 w-10 rounded-lg bg-primary/15 flex items-center justify-center">
                            <FolderPlus size={18} className="text-primary" />
                        </div>
                        <Input
                            placeholder={t('hostDetails.group.namePlaceholder')}
                            value={newGroupName}
                            onChange={(e) => setNewGroupName(e.target.value)}
                            className="h-10 flex-1"
                            autoFocus
                        />
                    </div>
                    <div className="relative">
                        <Input
                            placeholder={t('hostDetails.group.parentPlaceholder')}
                            value={newGroupParent}
                            onChange={(e) => setNewGroupParent(e.target.value)}
                            list="parent-group-options"
                            className="h-10"
                        />
                        <datalist id="parent-group-options">
                            {groups.map((g) => <option key={g} value={g} />)}
                        </datalist>
                    </div>
                </Card>

                <Button variant="ghost" className="w-full h-10 gap-2">
                    <Plus size={16} /> {t('hostDetails.group.addProtocol')}
                </Button>
            </AsidePanelContent>
        </AsidePanel>
    );
};

export default CreateGroupPanel;
