using Microsoft.Win32;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Input;

namespace Veilmark.Native;

public partial class MainWindow : Window
{
    internal const string Prompt = "Traducí el documento y conservá intactos todos los marcadores entre corchetes, por ejemplo [NOMBRE 01], incluidas sus repeticiones y en los lugares correspondientes.";
    internal const string PrivateBackupFilter = "Respaldo privado de Veilmark (*.veilmark-private)|*.veilmark-private";
    private JobStore? store;
    private NativeController? controller;
    private CancellationTokenSource? operation;
    private Job? anonymized;
    private Job? restored;
    private string? selectedRestoration;
    private string? reviewedJobId;
    private ReviewRow[] appliedReview = [];
    private string[] formats = [];
    private bool closeAfterOperation;

    public MainWindow()
    {
        InitializeComponent();
        ContentRendered += Initialize;
        Render();
    }

    private async void Initialize(object? sender, EventArgs e)
    {
        ContentRendered -= Initialize;
        try
        {
            store = new JobStore();
            controller = new NativeController(store, new WorkerClient());
            RefreshHistory();
            if (HistoryList.Items.OfType<HistoryRow>().FirstOrDefault(row => row.Pending is not null) is { } pending)
            {
                Navigation.SelectedItem = HistoryTab;
                HistoryList.SelectedItem = HistoryList.Items.OfType<HistoryRow>().FirstOrDefault(row => row.Pending?.Id == pending.Pending?.Id);
            }
        }
        catch (Exception error) when (IsOperational(error))
        {
            Status("El historial cifrado de este perfil no está disponible.");
            Render();
            return;
        }

        await WorkAsync("Abriendo el motor local…", async (_, cancel) =>
        {
            formats = await controller.CapabilitiesAsync(cancel);
            SupportedFormats.Visibility = Visible(formats.Length > 0);
            FormatsText.Text = string.Join(" · ", formats.Select(ext => "." + ext));
            WorkStatus.Visibility = Visibility.Collapsed;
        }, cancellable: false);
    }

    private void Navigate(object sender, SelectionChangedEventArgs e)
    {
        if (e.Source != Navigation || ResultCard is null) return;
        if (operation is null) WorkStatus.Visibility = Visibility.Collapsed;
        if (Navigation.SelectedItem == HistoryTab && store is not null) RefreshHistory();
        Render();
    }

    private async void OpenOriginal(object sender, RoutedEventArgs e)
    {
        if (controller is null || PickFile("Abrir original") is not { } input) return;
        await WorkAsync("Leyendo el original…", async (progress, cancel) =>
        {
            anonymized = await controller.AnonymizeAsync(input, progress, cancel);
            ResetDetails();
            Status("Documento anonimizado.");
        });
    }

    private async void OpenTranslated(object sender, RoutedEventArgs e)
    {
        if (controller is null || store is null || PickFile("Abrir traducción") is not { } input) return;
        await WorkAsync("Buscando la clave de este documento…", async (progress, cancel) =>
        {
            var inspection = await controller.InspectAsync(input, progress, cancel);
            var job = inspection.Matched;
            if (job is null && inspection.JobId is not null)
                throw new VeilmarkException("La clave de este documento no está en el historial. Podés importar su respaldo privado.");
            job ??= ChooseRecoveryJob();
            if (job is null)
            {
                Status("No se eligió un trabajo. El documento sigue intacto.");
                return;
            }
            restored = await controller.RestoreAsync(input, job, inspection, progress, cancel);
            selectedRestoration = restored.Restored?.StageId;
            ResetDetails();
            Status(restored.Restored!.MissingCount == 0
                ? "Restauración terminada."
                : "Restauración parcial. Podés guardar el resultado.");
        });
    }

    private async void SaveOutput(object sender, RoutedEventArgs e)
    {
        var (job, output) = Current();
        if (controller is null || job is null || output is null) return;
        var restoring = IsRestoring();
        var extension = Path.GetExtension(output.DisplayName);
        var dialog = new SaveFileDialog
        {
            Title = "Guardar documento",
            DefaultExt = extension,
            Filter = $"Documento {extension.ToUpperInvariant()} (*{extension})|*{extension}",
            FileName = output.DisplayName,
            AddExtension = true,
            OverwritePrompt = true,
            CheckPathExists = true,
            ValidateNames = true,
        };
        if (dialog.ShowDialog(this) != true) return;
        await WorkAsync("Guardando el documento…", async (progress, cancel) =>
        {
            var updated = await Task.Run(() => controller.Save(job, output, restoring, dialog.FileName, cancel, progress), cancel);
            if (restoring) restored = updated;
            else anonymized = updated;
            Status(!restoring && !updated.CapsuleEmbedded && updated.Capsule is not null
                ? "Documento guardado junto a su archivo complementario .veilmark."
                : "Documento guardado.");
        });
    }

    private void OpenOutput(object sender, RoutedEventArgs e) => LaunchSaved(folder: false);
    private void ShowFolder(object sender, RoutedEventArgs e) => LaunchSaved(folder: true);

    private void LaunchSaved(bool folder)
    {
        var (_, output) = Current();
        if (operation is not null || !SavedPathExists(output))
        {
            Status("El archivo guardado ya no está disponible.");
            Render();
            return;
        }
        var target = Path.GetFullPath(output!.SavedPath!);
        try
        {
            if (folder) target = Path.GetDirectoryName(target)!;
            using var process = Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
        }
        catch (Exception error) when (IsOperational(error))
        {
            Status(folder ? "Windows no pudo mostrar la carpeta." : "Windows no pudo abrir el archivo con su aplicación asociada.");
        }
    }

    private void CopyPrompt(object sender, RoutedEventArgs e)
    {
        try
        {
            Clipboard.SetText(Prompt);
            Status("Instrucción copiada.");
        }
        catch (System.Runtime.InteropServices.COMException)
        {
            Status("No se pudo acceder al portapapeles. Probá de nuevo.");
        }
    }

    private async void ImportBackup(object sender, RoutedEventArgs e)
    {
        if (store is null) return;
        var dialog = new OpenFileDialog { Title = "Importar respaldo privado", Filter = PrivateBackupFilter, CheckFileExists = true };
        if (dialog.ShowDialog(this) != true) return;
        await WorkAsync("Importando el respaldo…", async (_, cancel) =>
        {
            var job = await Task.Run(() => store.Import(dialog.FileName), cancel);
            RefreshHistory(job.Id);
            Status("La clave quedó guardada en el historial cifrado.");
        }, indeterminate: true);
    }

    private async void ExportBackup(object sender, RoutedEventArgs e)
    {
        if (store is null || HistoryList.SelectedItem is not HistoryRow row) return;
        var confirmed = MessageBox.Show(this, "Contiene las claves para restaurar. No lo compartas.",
            "Exportar respaldo privado", MessageBoxButton.OKCancel, MessageBoxImage.Warning, MessageBoxResult.Cancel);
        if (confirmed != MessageBoxResult.OK) return;
        var dialog = new SaveFileDialog
        {
            Title = "Guardar respaldo privado",
            DefaultExt = ".veilmark-private",
            FileName = "Respaldo-" + row.Job.Id + ".veilmark-private",
            Filter = PrivateBackupFilter,
            AddExtension = true,
            OverwritePrompt = true
        };
        if (dialog.ShowDialog(this) != true) return;
        if (!Path.GetExtension(dialog.FileName).Equals(".veilmark-private", StringComparison.OrdinalIgnoreCase))
        {
            Status("Conservá la extensión .veilmark-private para el respaldo.");
            return;
        }
        await WorkAsync("Exportando el respaldo…", async (_, cancel) =>
        {
            await Task.Run(() => store.Export(dialog.FileName, row.Job), cancel);
            Status("Respaldo privado guardado.");
        }, indeterminate: true);
    }

    private void OpenHistoryDoubleClick(object sender, MouseButtonEventArgs e)
    {
        if (ReopenHistory.IsEnabled) OpenHistory(sender, e);
    }

    private async void OpenHistory(object sender, RoutedEventArgs e)
    {
        if (operation is not null || HistoryList.SelectedItem is not HistoryRow row) return;
        if (row.Pending is { } pending && controller is not null)
        {
            Navigation.SelectedItem = pending.Restoring ? RestoreTab : AnonTab;
            await WorkAsync("Retomando el trabajo desde el archivo original…", async (progress, cancel) =>
            {
                var completed = await controller.ResumeAsync(row.Job, pending, progress, cancel);
                if (pending.Restoring)
                {
                    restored = completed;
                    selectedRestoration = completed.Restored?.StageId;
                    Status(completed.Restored?.MissingCount > 0 ? "Restauración parcial. Podés guardar el resultado." : "Restauración terminada.");
                }
                else
                {
                    anonymized = completed;
                    Status("Documento anonimizado.");
                }
                ResetDetails();
            });
            return;
        }
        if (row.Output is null) return;
        if (row.Restoring)
        {
            restored = row.Job;
            selectedRestoration = row.Output.StageId;
            Navigation.SelectedItem = RestoreTab;
        }
        else
        {
            anonymized = row.Job;
            Navigation.SelectedItem = AnonTab;
        }
        ResetDetails();
        Render();
    }

    private void SelectHistory(object sender, SelectionChangedEventArgs e)
    {
        if (ReopenHistory is null || BackupSelected is null) return;
        var row = HistoryList.SelectedItem as HistoryRow;
        ReopenHistory.Content = row?.Pending is null ? "_Reabrir" : "_Reanudar";
        ReopenHistory.IsEnabled = operation is null && (row?.Pending is not null || (row?.Output is not null
            && (store?.HasStage(row.Output) == true || SavedPathExists(row.Output))));
        BackupSelected.IsEnabled = operation is null && row?.Job.Capsule is not null;
    }

    private void RefreshHistory(string? selectId = null)
    {
        if (store is null) return;
        var selected = HistoryList.SelectedItem as HistoryRow;
        var jobs = store.List(out int unreadable);
        var rows = jobs.SelectMany(job => HistoryRows(job)).OrderByDescending(row => row.Date).ToArray();
        HistoryList.ItemsSource = rows;
        HistoryList.SelectedItem = rows.FirstOrDefault(row => row.Job.Id == (selectId ?? selected?.Job.Id)
            && (selectId is not null || (row.Output?.StageId == selected?.Output?.StageId && row.Pending?.Id == selected?.Pending?.Id)));
        HistoryDescription.Text = rows.Length == 0 ? "Los trabajos que completes van a aparecer acá."
            : unreadable > 0 ? $"Hay {unreadable} registros del historial que no se pudieron leer."
            : "Reabrí un trabajo o guardá su respaldo privado.";
    }

    private static IEnumerable<HistoryRow> HistoryRows(Job job)
    {
        foreach (var pending in job.Pending ?? [])
            yield return new HistoryRow(job, null, pending.Restoring, pending);
        if (job.Anonymized is not null) yield return new HistoryRow(job, job.Anonymized, false);
        foreach (var restoration in job.Restorations ?? [])
            yield return new HistoryRow(job, restoration, true);
        if (job.Anonymized is null && job.Restored is null && (job.Pending?.Length ?? 0) == 0 && job.Capsule is not null)
            yield return new HistoryRow(job, null, false);
    }

    private async void CorrectResult(object sender, RoutedEventArgs e)
    {
        if (controller is null || anonymized is not { } job) return;
        var excluded = appliedReview.Where(row => row.Excluded).Select(row => row.Id).ToArray();
        if (excluded.ToHashSet(StringComparer.Ordinal).SetEquals(job.Exclusions ?? []))
        {
            Status("No cambiaste las detecciones.");
            return;
        }
        await WorkAsync("Aplicando correcciones…", async (progress, cancel) =>
        {
            anonymized = await controller.CorrectAsync(job, excluded, progress, cancel);
            ResetDetails();
            Status("Versión corregida lista para guardar.");
        });
    }

    private Job? ChooseRecoveryJob()
    {
        if (store is null) return null;
        var available = store.List(out _).Where(job => job.Capsule is not null).Select(job => new HistoryRow(job, job.Anonymized, false)).ToArray();
        if (available.Length == 0)
            throw new VeilmarkException("No hay una clave de recuperación en el historial. Podés importar un respaldo privado.");
        var dialog = new Window
        {
            Owner = this, Title = "Vincular traducción", Width = 580, Height = 400, MinWidth = 445, MinHeight = 330,
            WindowStartupLocation = WindowStartupLocation.CenterOwner, Background = System.Windows.Media.Brushes.White,
            ShowInTaskbar = false, FontFamily = FontFamily, FontSize = FontSize,
            Icon = Icon,
        };
        var layout = new DockPanel { Margin = new Thickness(20) };
        var note = new TextBlock { Text = "El archivo no trae un identificador. Elegí el trabajo original.", Margin = new Thickness(0, 0, 0, 12) };
        DockPanel.SetDock(note, Dock.Top);
        layout.Children.Add(note);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 12, 0, 0) };
        DockPanel.SetDock(actions, Dock.Bottom);
        var cancel = new Button { Content = "Cancelar", IsCancel = true, Margin = new Thickness(0, 0, 8, 0) };
        var choose = new Button { Content = "Usar trabajo", IsDefault = true, IsEnabled = false };
        actions.Children.Add(cancel);
        actions.Children.Add(choose);
        layout.Children.Add(actions);
        var list = new ListBox { ItemsSource = available, DisplayMemberPath = nameof(HistoryRow.Title) };
        AutomationProperties.SetName(list, "Trabajo original");
        layout.Children.Add(list);
        list.SelectionChanged += (_, _) => choose.IsEnabled = list.SelectedItem is HistoryRow;
        choose.Click += (_, _) => { if (list.SelectedItem is HistoryRow) dialog.DialogResult = true; };
        list.MouseDoubleClick += (_, _) => { if (list.SelectedItem is HistoryRow) dialog.DialogResult = true; };
        dialog.Content = layout;
        return dialog.ShowDialog() == true ? (list.SelectedItem as HistoryRow)?.Job : null;
    }

    private string? PickFile(string title)
    {
        var formatsFilter = formats.Length > 0
            ? "Documentos compatibles|" + string.Join(';', formats.Select(ext => "*." + ext)) + "|"
            : "";
        var dialog = new OpenFileDialog
        {
            Title = title,
            Filter = formatsFilter + "Todos los archivos|*.*",
            CheckFileExists = true,
            CheckPathExists = true
        };
        return dialog.ShowDialog(this) is true ? dialog.FileName : null;
    }

    private async Task WorkAsync(string phase, Func<IProgress<WorkerStatus>, CancellationToken, Task> action,
        bool cancellable = true, bool indeterminate = false)
    {
        if (operation is not null) return;
        using var cancel = new CancellationTokenSource();
        operation = cancel;
        Status(phase);
        Progress.Value = 0;
        Progress.IsIndeterminate = indeterminate;
        Progress.Visibility = Visibility.Visible;
        CancelWork.Visibility = Visible(cancellable);
        CancelWork.IsEnabled = true;
        Render();
        var updates = new Progress<WorkerStatus>(update =>
        {
            if (operation != cancel || cancel.IsCancellationRequested) return;
            Status(update.Phase);
            Progress.Value = Math.Max(update.Progress, Progress.Value);
        });
        try { await action(updates, cancel.Token); }
        catch (OperationCanceledException) { Status("Operación cancelada."); }
        catch (VeilmarkException error) { Status(error.Message); }
        catch (Exception error) when (IsOperational(error))
        {
            Status(error is UnauthorizedAccessException
                ? "Windows no permitió acceder a esa ubicación. Elegí otra carpeta."
                : "No se pudo completar la operación. Verificá que el archivo esté disponible y que haya espacio libre.");
        }
        finally
        {
            operation = null;
            Progress.Visibility = CancelWork.Visibility = Visibility.Collapsed;
            Render();
            if (closeAfterOperation) Close();
        }
    }

    private void Cancel(object sender, RoutedEventArgs e)
    {
        CancelWork.IsEnabled = false;
        Status("Cancelando…");
        operation?.Cancel();
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        if (operation is not null)
        {
            e.Cancel = true;
            closeAfterOperation = true;
            operation.Cancel();
        }
        base.OnClosing(e);
    }

    protected override void OnClosed(EventArgs e)
    {
        store?.Dispose();
        base.OnClosed(e);
    }

    private void Render()
    {
        if (store is null)
        {
            Navigation.IsEnabled = false;
            return;
        }
        bool ready = operation is null;
        Navigation.IsEnabled = ready;
        PickOriginal.IsEnabled = PickTranslated.IsEnabled = ready && controller is not null;
        SelectHistory(this, null!);
        var (job, output) = Current();
        var hasResult = output is not null;
        ResultCard.Visibility = Visible(hasResult);
        CopyPromptButton.Visibility = Visible(anonymized?.Anonymized is not null);
        CopyPromptButton.IsEnabled = ready;
        if (output is null) return;

        var restoring = IsRestoring();
        ResultTitle.Text = restoring
            ? (output.MissingCount == 0 ? "Documento restaurado" : "Restauración parcial")
            : "Documento anonimizado";
        ResultFile.Text = output.DisplayName;
        ResultFile.ToolTip = output.DisplayName;
        var counts = restoring
            ? (output.Count == 1 ? "1 dato restaurado" : $"{output.Count} datos restaurados")
            : (output.Count == 1 ? "1 dato reemplazado" : $"{output.Count} datos reemplazados");
        if (output.MissingCount > 0) counts += $"   ·   {output.MissingCount} pendientes";
        if (!restoring && output.Groups.Length > 0)
            counts += "\n" + string.Join("   ·   ", output.Groups.GroupBy(group => group.Label)
                .Select(group => $"{group.Key} {group.Sum(item => item.Count)}"));
        ResultCounts.Text = counts;
        var warnings = output.Warnings.ToList();
        if (!restoring && job is { CapsuleEmbedded: false, Capsule: not null })
            warnings.Add("Guardá el archivo .veilmark que acompaña al documento para vincular la traducción.");
        ResultWarnings.Text = string.Join('\n', warnings);
        ResultWarnings.Visibility = Visible(warnings.Count > 0);
        MissingDetail.Visibility = Visible(output.Missing.Length > 0);
        MissingMarkers.Text = string.Join('\n', output.Missing);
        PreviewDetail.Visibility = Visible(output.Preview.Length > 0);
        PreviewText.Text = output.Preview;
        RenderReview(job, restoring, ready);
        Save.IsEnabled = ready && store.HasStage(output);
        var saved = SavedPathExists(output);
        OpenSaved.IsEnabled = ShowSaved.IsEnabled = ready && saved;
        SavedFile.Visibility = Visible(saved);
        SavedFile.Text = saved ? $"Guardado en {output.SavedPath}" : "";
    }

    private void RenderReview(Job? job, bool restoring, bool ready)
    {
        var canReview = !restoring && job?.SourceHash is not null && job.ReviewGroups is { Length: > 0 };
        ReviewDetail.Visibility = Visible(canReview);
        ReviewDetail.IsEnabled = ready;
        if (!canReview || reviewedJobId == job!.Id) return;
        reviewedJobId = job.Id;
        var excluded = (job.Exclusions ?? []).ToHashSet(StringComparer.Ordinal);
        appliedReview = job.ReviewGroups!.Where(group => group.Id is not null)
            .Select(group => new ReviewRow(group.Id!, $"[{group.Label} {group.Id}]  ·  {group.Count}", excluded.Contains(group.Id!))).ToArray();
        ReviewList.ItemsSource = appliedReview;
    }

    private void ResetDetails() => PreviewDetail.IsExpanded = MissingDetail.IsExpanded = ReviewDetail.IsExpanded = false;

    private bool IsRestoring() => Navigation.SelectedItem == RestoreTab;

    private (Job?, JobOutput?) Current() => Navigation.SelectedItem switch
    {
        var tab when tab == AnonTab => (anonymized, anonymized?.Anonymized),
        var tab when tab == RestoreTab => (restored, restored?.Restorations?.FirstOrDefault(item => item.StageId == selectedRestoration)),
        _ => (null, null)
    };

    private void Status(string text)
    {
        WorkStatus.Visibility = Visibility.Visible;
        StatusText.Text = text;
        if (UIElementAutomationPeer.FromElement(StatusText) is { } peer)
            peer.RaiseAutomationEvent(System.Windows.Automation.Peers.AutomationEvents.LiveRegionChanged);
    }

    private static bool SavedPathExists(JobOutput? output) =>
        output?.SavedPath is { } name && Path.IsPathFullyQualified(name) && File.Exists(name)
        && Path.GetExtension(name).Equals(Path.GetExtension(output.DisplayName), StringComparison.OrdinalIgnoreCase);

    private static Visibility Visible(bool value) => value ? Visibility.Visible : Visibility.Collapsed;
    private static bool IsOperational(Exception error) => error is IOException or UnauthorizedAccessException
        or CryptographicException or JsonException or Win32Exception or VeilmarkException;

    private sealed record HistoryRow(Job Job, JobOutput? Output, bool Restoring, PendingRun? Pending = null)
    {
        public DateTimeOffset Date => Pending?.StartedAt ?? Output?.CreatedAt ?? Job.CreatedAt;
        public string Title => $"{Date.LocalDateTime:g}   ·   {Job.OriginalName}   ·   " +
            (Pending is not null ? (Pending.Restoring ? "Restauración pendiente" : "Anonimización pendiente")
            : Output is null ? "Clave importada" : Restoring
                ? (Output.MissingCount > 0 ? "Parcial" : "Restaurado")
                : "Anonimizado");
    }

    private sealed class ReviewRow(string id, string title, bool excluded)
    {
        public string Id { get; } = id;
        public string Title { get; } = title;
        public bool Excluded { get; set; } = excluded;
    }
}
