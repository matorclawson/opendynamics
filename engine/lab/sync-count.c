// Linux-only disposable benchmark instrumentation. Never omits the real flush.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <unistd.h>
#include <stdatomic.h>
#include <stdio.h>
static atomic_uint calls;
static int count_sync(int fd,const char *name){
 int (*syncfn)(int)=dlsym(RTLD_NEXT,name);

 atomic_fetch_add(&calls,1);
 return syncfn(fd);
}
int fsync(int fd){return count_sync(fd,"fsync");}
int fdatasync(int fd){return count_sync(fd,"fdatasync");}
__attribute__((destructor)) static void report(void){fprintf(stderr,"sync calls %u\n",atomic_load(&calls));}
