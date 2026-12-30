// Invoked with the isolated app's live PIDs only. Pair observations by process start time too.
#include <libproc.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    char *end = NULL;
    long pid = strtol(argv[i], &end, 10);
    if (*end || pid <= 1 || pid > INT_MAX) return 1;
    struct rusage_info_v6 usage = {0};
    if (proc_pid_rusage((int)pid, RUSAGE_INFO_V6, (rusage_info_t *)&usage) != 0) continue;
    printf("%ld %llu %llu\n", pid, (unsigned long long)usage.ri_proc_start_abstime, (unsigned long long)usage.ri_energy_nj);
  }
  return 0;
}
