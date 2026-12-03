"use client";

import { useAppEnv, type AppEnv } from "@/components/projects/AppContext";
import { useProjectContext } from "@/components/projects/ProjectContext";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { getSecretPresence, setSecretValue } from "@/lib/api";
import type { SecretPresence } from "@/types";
import { CheckCircle2, KeyRound, Plus, RefreshCw, XCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

interface Props {
    deploymentId: number;
}

// Not a valid secret name, so it never collides with a row.
const NEW = "+";
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function SecretsPresencePanel({ deploymentId }: Props) {
    const t = useTranslations("secretsPresence");
    const { can } = useProjectContext();
    const env = useAppEnv();
    const [presence, setPresence] = useState<SecretPresence | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    // One row edited at a time; the value lives only in this state.
    const [editing, setEditing] = useState<string | null>(null);
    const [value, setValue] = useState("");
    const [newName, setNewName] = useState("");
    const [saving, setSaving] = useState(false);
    // Only the latest request may update the panel (env switched mid-flight).
    const latest = useRef(0);

    // A typed value never follows an env switch.
    const [shownEnv, setShownEnv] = useState<AppEnv>(env);
    if (shownEnv !== env) {
        setShownEnv(env);
        setEditing(null);
        setValue("");
        setNewName("");
    }

    const fetchPresence = useCallback(async () => {
        const seq = ++latest.current;
        setLoading(true);
        setError(null);
        try {
            const answer = await getSecretPresence(deploymentId, env);
            if (seq === latest.current) setPresence(answer);
        } catch (err) {
            if (seq === latest.current)
                setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (seq === latest.current) setLoading(false);
        }
    }, [deploymentId, env]);

    const close = () => {
        setEditing(null);
        setValue("");
        setNewName("");
    };

    useEffect(() => {
        fetchPresence();
    }, [fetchPresence]);

    const save = async (name: string) => {
        setSaving(true);
        try {
            await setSecretValue(deploymentId, name, value, env);
            toast.success(t("saved"));
            close();
            await fetchPresence();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const canWrite = can("app.editConfig") && Boolean(presence?.vault_path);
    const secrets = [...(presence?.secrets ?? [])].sort(
        (a, b) => Number(a.set) - Number(b.set) || a.name.localeCompare(b.name),
    );

    const valueForm = (name: string, nameField?: React.ReactNode) => (
        <form
            className="flex flex-1 items-center justify-end gap-2"
            onSubmit={(e) => {
                e.preventDefault();
                if (value && NAME.test(name) && !saving) save(name);
            }}
        >
            {nameField}
            <Input
                type="password"
                autoComplete="off"
                autoFocus={!nameField}
                aria-label={t("valueLabel", { name })}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === "Escape") close();
                }}
                className="h-8 max-w-xs font-mono"
            />
            <Button
                type="submit"
                size="sm"
                disabled={!value || !NAME.test(name) || saving}
            >
                {t("save")}
            </Button>
            <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={close}
                disabled={saving}
            >
                {t("cancel")}
            </Button>
        </form>
    );

    return (
        <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-4">
                <div className="space-y-1.5">
                    <CardTitle className="flex items-center gap-2">
                        <KeyRound className="h-4 w-4" />
                        {t("title")}
                    </CardTitle>
                    <CardDescription>{t("description")}</CardDescription>
                </div>
                <Button
                    variant="ghost"
                    size="icon"
                    onClick={fetchPresence}
                    disabled={loading}
                    aria-label={t("reload")}
                    title={t("reload")}
                >
                    <RefreshCw
                        className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"}
                    />
                </Button>
            </CardHeader>
            <CardContent className="space-y-4">
                {loading && !presence ? (
                    <Skeleton className="h-16 w-full" />
                ) : error ? (
                    <Alert variant="destructive">
                        <AlertDescription>
                            {t("loadFailed", { message: error })}
                        </AlertDescription>
                    </Alert>
                ) : presence ? (
                    <>
                        {secrets.length === 0 ? (
                            <p className="text-sm text-muted-foreground">
                                {t("none")}
                            </p>
                        ) : (
                            <ul className="divide-y rounded-md border">
                                {secrets.map((secret) => (
                                    <li
                                        key={secret.name}
                                        className="flex flex-wrap items-center justify-between gap-3 px-3 py-2"
                                    >
                                        <span className="font-mono text-sm">
                                            {secret.name}
                                        </span>
                                        {editing === secret.name ? (
                                            valueForm(secret.name)
                                        ) : (
                                            <span className="flex items-center gap-3">
                                                {secret.set ? (
                                                    <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                                                        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                                                        {t("set")}
                                                    </span>
                                                ) : (
                                                    <span className="flex items-center gap-1.5 text-sm font-medium text-red-600 dark:text-red-400">
                                                        <XCircle className="h-4 w-4" />
                                                        {t("missing")}
                                                    </span>
                                                )}
                                                {canWrite && (
                                                    <Button
                                                        size="sm"
                                                        variant="outline"
                                                        onClick={() => {
                                                            setValue("");
                                                            setEditing(secret.name);
                                                        }}
                                                    >
                                                        {secret.set
                                                            ? t("replace")
                                                            : t("setAction")}
                                                    </Button>
                                                )}
                                            </span>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                        {canWrite &&
                            (editing === NEW ? (
                                valueForm(
                                    newName,
                                    <Input
                                        autoComplete="off"
                                        autoFocus
                                        placeholder={t("nameLabel")}
                                        aria-label={t("nameLabel")}
                                        value={newName}
                                        onChange={(e) => setNewName(e.target.value.trim())}
                                        className="h-8 max-w-xs font-mono"
                                    />,
                                )
                            ) : (
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                        setValue("");
                                        setNewName("");
                                        setEditing(NEW);
                                    }}
                                >
                                    <Plus className="h-4 w-4" />
                                    {t("add")}
                                </Button>
                            ))}
                    </>
                ) : null}
            </CardContent>
        </Card>
    );
}
