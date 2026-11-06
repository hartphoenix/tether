#import <AppKit/AppKit.h>
#import <ServiceManagement/ServiceManagement.h>
#include <unistd.h>
#include <string.h>

int tether_service_control(const char *plistName, const char *operation, const char *identifier);

int main(int argc, char **argv) {
  // exec preserves launchd's PID and signal handling while following the current runtime.
  if (argc >= 3 && strcmp(argv[1], "--launch") == 0) {
    execv(argv[2], &argv[2]);
    perror("tether service launch");
    return 1;
  }
  if (argc != 4 || strcmp(argv[1], "--service") != 0) return 64;
  if (strcmp(argv[3], "status") != 0 && strcmp(argv[3], "register") != 0 && strcmp(argv[3], "unregister") != 0) return 64;
  int status = tether_service_control(argv[2], argv[3], NULL);
  if (status < 0) return 1;
  printf("%d\n", status);
  return 0;
}
// The legacy embedded-Bun app can load this entry point without changing its seal.
int tether_service_control(const char *plistName, const char *operation, const char *identifier) {
  @autoreleasepool {
    if (identifier && ![[NSBundle mainBundle].bundleIdentifier isEqualToString:[NSString stringWithUTF8String:identifier]]) return -1;
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    SMAppService *service = [SMAppService agentServiceWithPlistName:[NSString stringWithUTF8String:plistName]];
    NSError *error = nil;
    BOOL ok = YES;
    if (strcmp(operation, "register") == 0 && (service.status == SMAppServiceStatusNotRegistered || service.status == SMAppServiceStatusNotFound))
      ok = [service registerAndReturnError:&error];
    else if (strcmp(operation, "unregister") == 0 && service.status != SMAppServiceStatusNotRegistered && service.status != SMAppServiceStatusNotFound)
      ok = [service unregisterAndReturnError:&error];
    else if (strcmp(operation, "status") != 0 && strcmp(operation, "register") != 0 && strcmp(operation, "unregister") != 0) return -1;
    if (!ok) {
      fprintf(stderr, "%s (%ld): %s\n", error.domain.UTF8String, (long)error.code, error.localizedDescription.UTF8String);
      return -1;
    }
    return (int)service.status;
  }
}
