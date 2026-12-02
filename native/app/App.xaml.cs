using System.IO;
using System.Windows;

namespace Veilmark.Native;

public partial class App : Application
{
    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        if (e.Args.Length > 0 && e.Args[0] is "--self-test" or "--smoke")
        {
            try
            {
                await NativeChecks.RunAsync(e.Args);
                Shutdown(0);
            }
            catch (Exception error)
            {
                if (e.Args.Length >= 2)
                    await File.WriteAllTextAsync(e.Args[1], $"{error.GetType().Name}: {error.Message}\n{error.StackTrace}");
                Shutdown(1);
            }
            return;
        }

        var window = new MainWindow();
        MainWindow = window;
        ShutdownMode = ShutdownMode.OnMainWindowClose;
        window.Show();
    }
}
